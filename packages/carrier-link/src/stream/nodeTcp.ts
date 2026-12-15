import * as net from "node:net";
import type { ByteSocket, StreamAddress, StreamListener, StreamTransport } from "./types.js";

/** A ByteSocket over a node:net socket. */
class NodeByteSocket implements ByteSocket {
  private dataHandler: ((bytes: Uint8Array) => void) | null = null;
  private closeHandler: ((error?: Error) => void) | null = null;
  private held: Uint8Array[] = [];
  private closed = false;
  private closeError: Error | undefined;
  private closeReported = false;
  private readonly done: Promise<void>;

  constructor(private readonly socket: net.Socket) {
    socket.setNoDelay(true);
    socket.on("data", (buf: Buffer) => {
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
      if (this.dataHandler) this.dataHandler(bytes);
      else this.held.push(bytes);
    });
    socket.on("error", (e: Error) => {
      this.closeError = e;
    });
    this.done = new Promise<void>((resolve) => {
      socket.on("close", () => {
        this.closed = true;
        this.report();
        resolve();
      });
    });
  }

  write(bytes: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || this.socket.destroyed) {
        reject(new Error("socket is closed"));
        return;
      }
      this.socket.write(bytes, (err) => (err ? reject(err) : resolve()));
    });
  }

  onData(handler: (bytes: Uint8Array) => void): void {
    this.dataHandler = handler;
    const held = this.held;
    this.held = [];
    for (const b of held) handler(b);
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
    if (this.closed) this.report();
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.socket.writableLength > 0) this.socket.destroy();
    else {
      // Send what is queued and a clean end, then free the handle.
      this.socket.end();
      this.socket.once("finish", () => this.socket.destroy());
    }
    return this.done;
  }

  private report(): void {
    if (this.closeReported || !this.closeHandler) return;
    this.closeReported = true;
    this.closeHandler(this.closeError);
  }
}

export interface NodeTcpOptions {
  /** Interface to bind the listener to. Default 127.0.0.1. */
  host?: string;
}

/** Stream transport over TCP, for tests and servers. */
export class NodeTcpTransport implements StreamTransport {
  private readonly host: string;

  constructor(options: NodeTcpOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
  }

  listen(onSocket: (socket: ByteSocket) => void): Promise<StreamListener> {
    return new Promise((resolve, reject) => {
      const accepted = new Set<net.Socket>();
      const server = net.createServer((raw) => {
        accepted.add(raw);
        raw.once("close", () => accepted.delete(raw));
        onSocket(new NodeByteSocket(raw));
      });
      server.once("error", reject);
      server.listen(0, this.host, () => {
        server.off("error", reject);
        const addr = server.address() as net.AddressInfo;
        resolve({
          port: addr.port,
          close: () =>
            new Promise<void>((done) => {
              server.close(() => done());
              for (const s of accepted) s.destroy();
            }),
        });
      });
    });
  }

  dial(address: StreamAddress): Promise<ByteSocket> {
    return new Promise((resolve, reject) => {
      const raw = net.connect({ host: address.host, port: address.port });
      const fail = (e: Error): void => {
        raw.destroy();
        reject(e);
      };
      raw.once("error", fail);
      raw.once("connect", () => {
        raw.off("error", fail);
        resolve(new NodeByteSocket(raw));
      });
    });
  }
}
