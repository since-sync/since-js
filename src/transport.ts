// The HTTP side of the core: the three requests with the contract's headers,
// compression, timeouts and exact values. This is the TypeScript form of
// internal/client/transport.go.

import { abortReason, abortWith } from "./abort.js";
import {
  CompressAbove,
  ProtocolVersion,
  type Change,
  type FilledOptions,
  type Key,
  type Local,
  type Row,
  type Zstd,
} from "./host.js";

// Request timeouts from the contract, in milliseconds. fetch has no separate
// connect timeout, so each request's timeout covers connecting as well.
export const ConnectTimeout = 30_000;
export const CheckTimeout = 30_000;
export const PullTimeout = 120_000;
export const PushTimeout = 120_000;

// An answer other than 2xx. retryAfter is the Retry-After header in
// milliseconds (whole seconds from the header), or 0 when absent.
export class HttpError extends Error {
  readonly status: number;
  // The body's "error".
  readonly code: string;
  // The body's "reason" (409).
  readonly reason: string;
  // The body's "detail".
  readonly detail: string;
  readonly retryAfter: number;

  constructor(status: number, code: string, reason: string, detail: string, retryAfter: number) {
    let s = `sync server answered ${status}`;
    if (code !== "") s += " " + code;
    if (reason !== "") s += " (" + reason + ")";
    if (detail !== "") s += ": " + detail;
    super(s);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.detail = detail;
    this.retryAfter = retryAfter;
  }
}

// The app's token function returned an empty or non-string value. Nothing was
// sent. It is final: asking again would give the same nothing, and the cycle
// reports it as an auth-failed event.
export class TokenMissingError extends Error {
  constructor() {
    super(
      "the token function returned nothing (an empty or non-string token), so no request was sent; make it return the JWT as a non-empty string",
    );
    this.name = "TokenMissingError";
  }
}

// A failure with no usable answer: a timeout, a dropped connection or a body
// that could not be read. The same request may be sent again.
export class TransportError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super("sync request failed: " + describe(cause));
    this.name = "TransportError";
    this.cause = cause;
  }
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// One pull answer. Change values are kept exact (see parseExact).
export interface PullPage {
  cursor: string;
  more: boolean;
  bootstrap: boolean;
  openGroup: boolean;
  totalPages: number;
  totalPagesCapped: boolean;
  changes: Change[];
  // From the header, in milliseconds; set on a waiting page.
  retryAfter: number;
}

export interface CheckAnswer {
  hasChanges: boolean;
  cursor: string;
}

interface PushChange {
  table: string;
  key: Key;
  values: Row;
  version?: string;
}

export interface PushResult {
  table: string;
  key: Key;
  status: string;
  version?: string;
  row?: Row;
  current?: Row;
  reason?: string;
  detail?: string;
}

export interface PushAnswer {
  results: PushResult[];
}

// rawJSON is the platform's JSON.rawJSON where it has one (Node 22, current
// browsers): a value JSON.stringify writes out as the given text.
const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON;

// parseExact is JSON.parse that keeps every number's text: a number whose
// text a double does not give back unchanged (a bigint past 2^53, a numeric
// with many digits, 1.50) is kept as a raw JSON value made by JSON.rawJSON,
// so it is written back as the very same number text, as the Go core keeps
// the raw bytes. A runtime without JSON.rawJSON keeps the source text as a
// string instead; pushed back, the server reads the string as the same
// number. Needs JSON.parse source text access; without it numbers parse as
// plain JSON.parse does.
export function parseExact(text: string): unknown {
  return JSON.parse(text, function (
    this: unknown,
    _key: string,
    value: unknown,
    ctx?: { source?: string },
  ) {
    if (typeof value === "number" && ctx?.source !== undefined && String(value) !== ctx.source) {
      return rawJSON ? rawJSON(ctx.source) : ctx.source;
    }
    return value;
  } as (this: unknown, key: string, value: unknown) => unknown);
}

// encodePush builds the uncompressed body for rows. Values pass through
// untouched; a value kept exact goes out as its source text.
export function encodePush(rows: Local[]): Uint8Array {
  const changes: PushChange[] = rows.map((r) => {
    const c: PushChange = { table: r.table, key: r.key, values: r.values };
    if (r.version !== "") c.version = r.version;
    return c;
  });
  return utf8Encode(JSON.stringify({ changes }));
}

// utf8Encode and utf8Decode use TextEncoder and TextDecoder where the
// platform has them. Hermes has no TextDecoder (Expo adds one in recent
// SDKs, plain React Native does not), so a small decoder stands in.
export function utf8Encode(text: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text);
  const out: number[] = [];
  for (const ch of text) {
    let c = ch.codePointAt(0)!;
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // a lone surrogate
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

export function utf8Decode(data: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(data);
  let out = "";
  const chunk: number[] = [];
  const flush = (): void => {
    out += String.fromCharCode(...chunk);
    chunk.length = 0;
  };
  const push = (cp: number): void => {
    if (cp > 0xffff) {
      cp -= 0x10000;
      chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else chunk.push(cp);
    if (chunk.length >= 4096) flush();
  };
  let i = 0;
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) i = 3; // a byte order mark
  while (i < data.length) {
    const b = data[i];
    const n = b < 0x80 ? 0 : b >= 0xc2 && b < 0xe0 ? 1 : b >= 0xe0 && b < 0xf0 ? 2 : b >= 0xf0 && b < 0xf5 ? 3 : -1;
    if (n < 0) {
      push(0xfffd);
      i++;
      continue;
    }
    let cp = n === 0 ? b : b & (0x3f >> n);
    let j = 1;
    for (; j <= n; j++) {
      const c = data[i + j];
      if (c === undefined || (c & 0xc0) !== 0x80) break;
      cp = (cp << 6) | (c & 63);
    }
    if (j <= n || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || (n === 2 && cp < 0x800) || (n === 3 && cp < 0x10000)) {
      push(0xfffd);
      i += j <= n ? Math.max(1, j) : 1; // a cut-off sequence is one bad character; an overlong or surrogate one is not
      continue;
    }
    push(cp);
    i += n + 1;
  }
  flush();
  return out;
}

// retryAfter reads the Retry-After header as whole seconds and returns
// milliseconds; 0 when absent or not a whole number of seconds. It accepts
// what Go's strconv.Atoi accepts (an optional sign, then digits) and
// refuses a negative value.
export function retryAfter(headers: Headers): number {
  const v = (headers.get("Retry-After") ?? "").trim();
  if (v === "" || !/^[+-]?[0-9]+$/.test(v)) return 0;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) return 0;
  return n * 1000;
}

const zstdMagic = [0x28, 0xb5, 0x2f, 0xfd];
const gzipMagic = [0x1f, 0x8b];

function startsWith(data: Uint8Array, magic: number[]): boolean {
  if (data.length < magic.length) return false;
  return magic.every((b, i) => data[i] === b);
}

// Runs data through a platform CompressionStream or DecompressionStream.
async function pipeThrough(
  data: Uint8Array,
  stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
): Promise<Uint8Array> {
  const out = new Response(new Blob([data]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

function hasCompressionStreams(): boolean {
  return typeof CompressionStream !== "undefined" && typeof DecompressionStream !== "undefined";
}

// formEncode is application/x-www-form-urlencoded escaping, the same text
// URLSearchParams writes. It is done by hand because React Native's own
// URLSearchParams has methods that throw "not implemented" (set among them).
function formEncode(s: string): string {
  return encodeURIComponent(s)
    .replace(/%20/g, "+")
    .replace(/[!'()~]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

// Joins the caller's signal with a timeout. The returned signal aborts when
// either does; done must be called when the request ends.
function withTimeout(
  parent: AbortSignal,
  ms: number,
): { signal: AbortSignal; timedOut: () => boolean; done: () => void } {
  const ctl = new AbortController();
  let fired = false;
  const onAbort = (): void => abortWith(ctl, abortReason(parent));
  if (parent.aborted) onAbort();
  else parent.addEventListener("abort", onAbort, { once: true });
  const t = setTimeout(() => {
    fired = true;
    abortWith(ctl, new Error(`request timed out after ${ms} ms`));
  }, ms);
  return {
    signal: ctl.signal,
    timedOut: () => fired,
    done: () => {
      clearTimeout(t);
      parent.removeEventListener("abort", onAbort);
    },
  };
}

// Transport sends the three requests with the contract's headers.
export class Transport {
  private readonly base: string;
  // "" when the token carries the device claim.
  private readonly device: string;
  private readonly fetchFn: typeof fetch;
  private readonly token: (signal: AbortSignal, refresh: boolean) => Promise<string>;
  private readonly zstd: Zstd | undefined;

  constructor(o: FilledOptions) {
    this.base = o.baseUrl.replace(/\/+$/, "");
    this.device = o.tokenHasDevice ? "" : o.deviceId;
    this.fetchFn = o.fetch;
    this.token = (signal, refresh) => o.host.token(signal, refresh);
    this.zstd = o.zstd;
  }

  // The Accept-Encoding this client can decode. zstd only when a codec was
  // supplied. Browsers ignore this header and send their own, and decode
  // gzip themselves; that is fine, since the answer is checked by its bytes.
  // Where the platform has no way to decode gzip and no zstd codec was
  // given (React Native's Hermes has no DecompressionStream), the header is
  // left out: the platform's own networking then asks for what it can
  // decode itself, and decodes it before the body reaches this code.
  private acceptEncoding(): string | undefined {
    if (this.zstd) return "zstd, gzip";
    return hasCompressionStreams() ? "gzip" : undefined;
  }

  // do sends one request. body is uncompressed; it is compressed when larger
  // than CompressAbove, with zstd when a codec was supplied and otherwise
  // with the platform's gzip when it has one. refresh asks token for a new
  // token. It returns the answer's headers and decoded body text.
  async do(
    signal: AbortSignal,
    method: string,
    path: string,
    query: Record<string, string> | undefined,
    body: Uint8Array | undefined,
    timeout: number,
    refresh: boolean,
  ): Promise<{ headers: Headers; text: string }> {
    const tok: unknown = await this.token(signal, refresh);
    if (typeof tok !== "string" || tok.trim() === "") throw new TokenMissingError();
    let u = this.base + path;
    if (query && Object.keys(query).length > 0) {
      // Sorted by key, as Go's url.Values.Encode does.
      u += "?" + Object.keys(query).sort().map((k) => formEncode(k) + "=" + formEncode(query[k])).join("&");
    }

    const headers: Record<string, string> = {
      Authorization: "Bearer " + tok,
      "Since-Protocol": ProtocolVersion,
    };
    const ae = this.acceptEncoding();
    if (ae !== undefined) headers["Accept-Encoding"] = ae;
    if (this.device !== "") headers["Since-Device"] = this.device;

    let send: Uint8Array | undefined = body;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      if (body.length > CompressAbove) {
        if (this.zstd) {
          send = await this.zstd.compress(body);
          headers["Content-Encoding"] = "zstd";
        } else if (hasCompressionStreams()) {
          send = await pipeThrough(body, new CompressionStream("gzip"));
          headers["Content-Encoding"] = "gzip";
        }
      }
    }

    const t = withTimeout(signal, timeout);
    let res: Response;
    let raw: Uint8Array;
    try {
      res = await this.fetchFn(u, { method, headers, body: send, signal: t.signal });
      raw = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (signal.aborted) throw abortReason(signal);
      throw new TransportError(e);
    } finally {
      t.done();
    }

    let text: string;
    try {
      text = utf8Decode(await this.decode(res.headers, raw));
    } catch (e) {
      throw new TransportError(e);
    }

    if (res.status < 200 || res.status > 299) {
      let code = "";
      let reason = "";
      let detail = "";
      try {
        const eb = JSON.parse(text) as { error?: unknown; reason?: unknown; detail?: unknown };
        if (eb !== null && typeof eb === "object") {
          if (typeof eb.error === "string") code = eb.error;
          if (typeof eb.reason === "string") reason = eb.reason;
          if (typeof eb.detail === "string") detail = eb.detail;
        }
      } catch {
        // A body that is not JSON leaves the fields empty.
      }
      throw new HttpError(res.status, code, reason, detail, retryAfter(res.headers));
    }
    return { headers: res.headers, text };
  }

  // decode undoes the answer's Content-Encoding. fetch usually decodes gzip
  // (and in some runtimes zstd) itself while keeping the header, so the bytes
  // decide: a JSON body never starts with the gzip or zstd magic number.
  private async decode(headers: Headers, raw: Uint8Array): Promise<Uint8Array> {
    const enc = (headers.get("Content-Encoding") ?? "").trim().toLowerCase();
    switch (enc) {
      case "":
      case "identity":
        return raw;
      case "zstd":
        if (!startsWith(raw, zstdMagic)) return raw;
        if (!this.zstd) throw new Error("answer is zstd and no zstd codec was supplied");
        return await this.zstd.decompress(raw);
      case "gzip":
        if (!startsWith(raw, gzipMagic)) return raw;
        if (!hasCompressionStreams()) throw new Error("answer is gzip and the platform cannot decode it");
        return await pipeThrough(raw, new DecompressionStream("gzip"));
      default:
        throw new Error(`unknown content encoding "${headers.get("Content-Encoding") ?? ""}"`);
    }
  }

  async check(signal: AbortSignal, cursor: string, refresh: boolean): Promise<CheckAnswer> {
    const { text } = await this.do(signal, "GET", "/sync/check", { cursor }, undefined, CheckTimeout, refresh);
    let a: Partial<CheckAnswer>;
    try {
      a = JSON.parse(text) as Partial<CheckAnswer>;
    } catch (e) {
      throw new TransportError(new Error("check answer: " + describe(e)));
    }
    return { hasChanges: a.hasChanges === true, cursor: a.cursor ?? "" };
  }

  async pull(signal: AbortSignal, cursor: string, limit: number, refresh: boolean): Promise<PullPage> {
    const q: Record<string, string> = { limit: String(limit) };
    if (cursor !== "") q.cursor = cursor;
    const { headers, text } = await this.do(signal, "GET", "/sync/pull", q, undefined, PullTimeout, refresh);
    let p: Partial<PullPage>;
    try {
      p = parseExact(text) as Partial<PullPage>;
    } catch (e) {
      throw new TransportError(new Error("pull answer: " + describe(e)));
    }
    return {
      cursor: p.cursor ?? "",
      more: p.more === true,
      bootstrap: p.bootstrap === true,
      openGroup: p.openGroup === true,
      totalPages: typeof p.totalPages === "number" ? p.totalPages : 0,
      totalPagesCapped: p.totalPagesCapped === true,
      changes: p.changes ?? [],
      retryAfter: retryAfter(headers),
    };
  }

  // push sends one already encoded body (resent byte for byte on a retry).
  async push(signal: AbortSignal, body: Uint8Array, refresh: boolean): Promise<PushAnswer> {
    const { text } = await this.do(signal, "POST", "/sync/push", undefined, body, PushTimeout, refresh);
    let a: Partial<PushAnswer>;
    try {
      a = parseExact(text) as Partial<PushAnswer>;
    } catch (e) {
      throw new TransportError(new Error("push answer: " + describe(e)));
    }
    return { results: a.results ?? [] };
  }
}
