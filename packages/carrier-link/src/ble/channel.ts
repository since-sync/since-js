// One open conversation with a peer over Bluetooth packets.
// The same class serves both roles: as central the pipe writes to `rx`,
// as peripheral it notifies on `tx`.

import type { Channel } from "../../../../src/link.js";
import { Assembler, Chunker, MIN_PACKET_SIZE } from "../wire/index.js";

export interface PacketPipe {
  /** Most bytes one packet may hold right now (already capped at 512). */
  packetSize(): number;
  /** Resolves when the radio stack has accepted the packet. */
  write(packet: Uint8Array): Promise<void>;
  /** Let go of the radio connection, if this side owns one. */
  release(): void;
}

export class BleChannel implements Channel {
  readonly link = "ble";
  // The packet size is given with every message, because the usable size can change.
  private readonly chunker = new Chunker(MIN_PACKET_SIZE);
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private closeError: Error | undefined;
  private messageHandler: ((m: Uint8Array) => void) | undefined;
  private backlog: Uint8Array[] = [];
  private closeHandler: ((e?: Error) => void) | undefined;
  private closeReported = false;

  constructor(
    readonly peer: string,
    private readonly pipe: PacketPipe,
    private readonly maxMessage: number,
    private readonly assembler: Assembler,
    private readonly finished: (channel: BleChannel) => void,
  ) {}

  send(message: Uint8Array): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Channel is closed"));
    if (message.length > this.maxMessage) {
      return Promise.reject(new Error(`Message of ${message.length} bytes is over the limit of ${this.maxMessage}`));
    }
    const run = this.tail.then(() => this.writeMessage(message));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async writeMessage(message: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("Channel is closed");
    // Empty messages are refused here (ChunkError "empty"); nothing is sent and the channel stays open.
    const packets = this.chunker.chunk(message, this.pipe.packetSize());
    for (const p of packets) {
      if (this.closed) throw this.closeError ?? new Error("Channel is closed");
      try {
        await this.pipe.write(p);
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        this.fail(err, false);
        throw err;
      }
    }
  }

  onMessage(handler: (message: Uint8Array) => void): void {
    this.messageHandler = handler;
    const pending = this.backlog;
    this.backlog = [];
    for (const m of pending) this.dispatch(m);
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
    if (this.closed) this.reportClose();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.finish(undefined);
    await this.sayGoodbye(false);
    this.pipe.release();
  }

  /** The link feeds every packet that arrives for this channel here. */
  deliver(bytes: Uint8Array): void {
    if (this.closed) return;
    try {
      const piece = this.assembler.read(bytes);
      if (piece.kind === "message") this.dispatch(piece.data);
      else if (piece.kind === "close") {
        this.finish(piece.error ? new Error("The other side closed the channel after an error") : undefined);
        this.pipe.release();
      }
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)), true);
    }
  }

  /** Close with an error. tellPeer sends a goodbye packet if the radio still can. */
  fail(error: Error, tellPeer: boolean): void {
    if (this.closed) return;
    this.finish(error);
    if (tellPeer) void this.sayGoodbye(true).then(() => this.pipe.release());
    else this.pipe.release();
  }

  private sayGoodbye(error: boolean): Promise<void> {
    return this.pipe.write(this.chunker.close(error)).catch(() => undefined);
  }

  private finish(error: Error | undefined): void {
    this.closed = true;
    this.closeError = error;
    this.backlog = [];
    this.finished(this);
    this.reportClose();
  }

  private reportClose(): void {
    if (this.closeReported || !this.closeHandler) return;
    this.closeReported = true;
    const handler = this.closeHandler;
    handler(this.closeError);
  }

  private dispatch(message: Uint8Array): void {
    if (!this.messageHandler) {
      this.backlog.push(message);
      return;
    }
    try {
      this.messageHandler(message);
    } catch {
      // A handler that throws must not break the radio callback it ran in.
    }
  }
}
