// Small interfaces that StreamLink is written against. Phone adapters
// (Bonjour, NSD, Wi-Fi Aware, React Native sockets) implement these later.

/** Where to dial a peer. Produced by a Discovery, consumed by a StreamTransport. */
export interface StreamAddress {
  host: string;
  port: number;
}

/** Callbacks a Discovery uses to report what it sees. */
export interface DiscoveryEvents {
  /**
   * A peer's advert was seen (25 bytes) along with where to dial it. May repeat.
   * The adverts of other apps arrive here too; the link filters them.
   */
  up(peerAdvert: Uint8Array, address: StreamAddress): void;
  /** The peer is gone. `key` is the lowercase hex of the peer's 16 random bytes (advert bytes 9..24). */
  down(key: string): void;
}

/** Announces our advert and our port, and reports what others announce. */
export interface Discovery {
  start(advertBytes: Uint8Array, port: number, on: DiscoveryEvents): Promise<void>;
  stop(): Promise<void>;
}

/** One open byte stream. */
export interface ByteSocket {
  /** Resolves when the bytes are handed to the operating system. Rejects if the socket is broken. */
  write(bytes: Uint8Array): Promise<void>;
  /** One handler at a time. Bytes that arrive before a handler is set are held, not dropped. */
  onData(handler: (bytes: Uint8Array) => void): void;
  /** Called once when the socket ends, with an error if it broke. Fires at once if already closed. */
  onClose(handler: (error?: Error) => void): void;
  close(): Promise<void>;
}

export interface StreamListener {
  port: number;
  close(): Promise<void>;
}

export interface StreamTransport {
  listen(onSocket: (socket: ByteSocket) => void): Promise<StreamListener>;
  dial(address: StreamAddress): Promise<ByteSocket>;
}

/** Time source, injected so tests do not wait. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
