import type { Advert, Channel, Link, LinkEvents, PeerSighting } from "../../../../src/link.js";
import { systemClock, type Clock } from "../clock.js";
import {
  ADVERT_LENGTH,
  FRAME_HEADER_LENGTH,
  FrameError,
  FrameReader,
  FrameWriter,
  decodeAdvert,
  encodeAdvert,
  peerHex,
  tagsEqual,
} from "../wire/index.js";
import type { ByteSocket, Discovery, StreamAddress, StreamListener, StreamTransport } from "./types.js";

export interface StreamLinkOptions {
  /** Largest message in either direction. Default 1 MiB. */
  maxMessage?: number;
  /** How long a connection may take to deliver the other side's hello. Default 5000. */
  helloTimeoutMs?: number;
  clock?: Clock;
}

const DEFAULT_MAX_MESSAGE = 1024 * 1024;
const DEFAULT_HELLO_TIMEOUT_MS = 5000;

/** Everything that exists only while the link is started. */
interface Run {
  advert: Advert;
  ownAdvert: Uint8Array;
  ownPeer: string;
  events: LinkEvents;
  listener: StreamListener | null;
  sockets: Set<ByteSocket>;
  seen: Set<string>;
}

class StreamChannel implements Channel {
  private messageHandler: ((m: Uint8Array) => void) | null = null;
  private closeHandler: ((e?: Error) => void) | null = null;
  private queued: Uint8Array[] = [];
  private closed = false;
  private closeReported = false;
  private closeError: Error | undefined;
  private failure: Error | undefined;

  constructor(
    readonly peer: string,
    readonly link: string,
    private readonly socket: ByteSocket,
    private readonly reader: FrameReader,
    private readonly writer: FrameWriter,
  ) {}

  async send(message: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("channel is closed");
    // Empty and oversized messages are refused here, before anything is written.
    const frame = this.writer.frame(message);
    await this.socket.write(frame);
  }

  onMessage(handler: (message: Uint8Array) => void): void {
    this.messageHandler = handler;
    const queued = this.queued;
    this.queued = [];
    for (const m of queued) handler(m);
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
    if (this.closed) this.report();
  }

  close(): Promise<void> {
    return this.socket.close();
  }

  /** Takes bytes from the socket. A bad frame closes the channel. */
  feed(bytes: Uint8Array): void {
    if (this.closed || this.failure) return;
    try {
      for (const frame of this.reader.push(bytes)) {
        if (this.messageHandler) this.messageHandler(frame);
        else this.queued.push(frame);
      }
    } catch (e) {
      this.failure = e instanceof Error ? e : new FrameError("too-large", String(e));
      void this.socket.close();
    }
  }

  socketClosed(error?: Error): void {
    this.closed = true;
    this.closeError = this.failure ?? error;
    this.report();
  }

  private report(): void {
    if (this.closeReported || !this.closeHandler) return;
    this.closeReported = true;
    this.closeHandler(this.closeError);
  }
}

/** A Link over any transport that gives discovery plus a byte stream. */
export class StreamLink implements Link {
  readonly maxMessage: number;
  private readonly helloTimeoutMs: number;
  private readonly clock: Clock;
  private run: Run | null = null;

  constructor(
    readonly name: string,
    readonly priority: number,
    private readonly discovery: Discovery,
    private readonly transport: StreamTransport,
    options: StreamLinkOptions = {},
  ) {
    this.maxMessage = options.maxMessage ?? DEFAULT_MAX_MESSAGE;
    this.helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.clock = options.clock ?? systemClock;
  }

  async start(advert: Advert, events: LinkEvents): Promise<void> {
    if (this.run) await this.stop();
    const ownAdvert = encodeAdvert(advert);
    const run: Run = {
      advert,
      ownAdvert,
      ownPeer: peerHex(advert.peer),
      events,
      listener: null,
      sockets: new Set(),
      seen: new Set(),
    };
    this.run = run;
    try {
      run.listener = await this.transport.listen((socket) => this.accept(run, socket));
      await this.discovery.start(ownAdvert, run.listener.port, {
        up: (peerAdvert, address) => this.sighted(run, peerAdvert, address),
        down: (key) => {
          if (this.run !== run || !run.seen.delete(key)) return;
          events.lost(key);
        },
      });
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  async stop(): Promise<void> {
    const run = this.run;
    if (!run) return;
    this.run = null;
    run.seen.clear();
    await this.discovery.stop();
    const listener = run.listener;
    await Promise.all([
      ...[...run.sockets].map((s) => s.close()),
      listener ? listener.close() : Promise.resolve(),
    ]);
  }

  async connect(sighting: PeerSighting): Promise<Channel> {
    const run = this.run;
    if (!run) throw new Error("link is not started");
    const socket = await this.transport.dial(sighting.address as StreamAddress);
    run.sockets.add(socket);
    if (this.run !== run) {
      void socket.close();
      throw new Error("link was stopped");
    }
    return this.handshake(run, socket, sighting.peer);
  }

  private sighted(run: Run, peerAdvert: Uint8Array, address: StreamAddress): void {
    if (this.run !== run) return;
    const peer = matchingPeer(peerAdvert, run.advert);
    if (peer === undefined || peer === run.ownPeer) return;
    run.seen.add(peer);
    run.events.found({ peer, link: this.name, address });
  }

  private accept(run: Run, socket: ByteSocket): void {
    run.sockets.add(socket);
    if (this.run !== run) {
      void socket.close();
      return;
    }
    this.handshake(run, socket).then(
      (channel) => {
        if (this.run !== run) void channel.close();
        else run.events.incoming(channel);
      },
      () => {
        // The socket is already closed by the handshake.
      },
    );
  }

  /** Swap hellos, check them, then turn the socket into a channel. */
  private handshake(run: Run, socket: ByteSocket, expectPeer?: string): Promise<StreamChannel> {
    return new Promise<StreamChannel>((resolve, reject) => {
      // Until the hello is in, the only frame allowed is exactly one advert long.
      // Bytes after the hello belong to the channel's own reader, which allows larger messages.
      const helloReader = new FrameReader(ADVERT_LENGTH);
      let helloBytes = 0;
      let settled = false;
      let channel: StreamChannel | null = null;

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        void socket.close();
        reject(error);
      };

      const timer = this.clock.setTimeout(() => fail(new Error("hello did not arrive in time")), this.helloTimeoutMs);

      socket.onClose((error) => {
        run.sockets.delete(socket);
        if (!settled) fail(error ?? new Error("connection closed before hello"));
        else channel?.socketClosed(error);
      });

      socket.onData((bytes) => {
        if (channel) {
          channel.feed(bytes);
          return;
        }
        if (settled) return;
        const room = FRAME_HEADER_LENGTH + ADVERT_LENGTH - helloBytes;
        const part = bytes.subarray(0, room);
        const rest = bytes.subarray(part.length);
        helloBytes += part.length;
        let hello: Uint8Array | undefined;
        try {
          hello = helloReader.push(part)[0];
        } catch (e) {
          fail(e instanceof Error ? e : new Error(String(e)));
          return;
        }
        if (!hello) return;
        if (hello.length !== ADVERT_LENGTH) return fail(new Error("bad hello length"));
        const peer = matchingPeer(hello, run.advert);
        if (peer === undefined) return fail(new Error("hello does not match our tag"));
        if (peer === run.ownPeer) return fail(new Error("connected to ourselves"));
        if (expectPeer !== undefined && peer !== expectPeer) return fail(new Error("hello is from a different peer"));
        settled = true;
        this.clock.clearTimeout(timer);
        channel = new StreamChannel(
          peer,
          this.name,
          socket,
          new FrameReader(this.maxMessage),
          new FrameWriter(this.maxMessage),
        );
        resolve(channel);
        // Messages that came in the same read as the hello.
        if (rest.length > 0) channel.feed(rest);
      });

      // Our own hello goes first in our direction.
      socket.write(helloFrame(run)).catch((e: unknown) => {
        fail(e instanceof Error ? e : new Error(String(e)));
      });
    });
  }
}

const helloWriter = new FrameWriter(ADVERT_LENGTH);

function helloFrame(run: Run): Uint8Array {
  return helloWriter.frame(run.ownAdvert);
}

/** The peer id (hex) if `bytes` is a readable advert carrying our tag, else undefined. */
function matchingPeer(bytes: Uint8Array, own: Advert): string | undefined {
  try {
    const theirs = decodeAdvert(bytes);
    return tagsEqual(theirs.tag, own.tag) ? peerHex(theirs.peer) : undefined;
  } catch {
    return undefined;
  }
}
