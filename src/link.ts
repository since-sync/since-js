// The contract between the core and a local link.
//
// A link finds nearby devices and moves bytes. It holds no tokens, keys,
// rules or data and never talks to the server. The core opens its own
// encrypted session over the bytes a link moves, so a link sees only
// ciphertext after the first handshake message.

/** What a device announces so that only matching devices connect. */
export interface Advert {
  /** Protocol version of the announcement. */
  version: number;
  /** 8 bytes: who may talk to whom. See matchTag in @since-sync/carrier-sdk. */
  tag: Uint8Array;
  /** 16 random bytes, new each time the link starts. Never a device id. */
  peer: Uint8Array;
}

/** A nearby device, as one link sees it. */
export interface PeerSighting {
  /** Hex of the peer's 16 random bytes. The same on every link. */
  peer: string;
  /** Name of the link that saw it, for example "ble" or "wifi-direct". */
  link: string;
  /** Opaque to everyone but the link that produced it. */
  address: unknown;
  /** Signal strength if the link knows it, in dBm. */
  rssi?: number;
}

/** An open two-way connection to one peer. Messages arrive whole, in order. */
export interface Channel {
  readonly peer: string;
  readonly link: string;
  /**
   * Resolves when the message is handed to the radio or socket. Applies backpressure.
   * A message must be 1 byte up to the link's maxMessage. An empty message is
   * refused: send() rejects and the channel stays open. The core never sends one.
   */
  send(message: Uint8Array): Promise<void>;
  /** One handler at a time; setting it again replaces it. */
  onMessage(handler: (message: Uint8Array) => void): void;
  /** Called once, with an error if the connection broke. */
  onClose(handler: (error?: Error) => void): void;
  close(): Promise<void>;
}

export interface LinkEvents {
  /** A matching peer is in range. May repeat for the same peer. */
  found(sighting: PeerSighting): void;
  /** A peer has not been seen for the link's own timeout. */
  lost(peer: string): void;
  /** A peer connected to us. */
  incoming(channel: Channel): void;
  /** The link cannot run right now (radio off, permission refused). */
  unavailable(reason: string): void;
}

/** One way of reaching nearby devices. */
export interface Link {
  /** Short stable name: "ble", "wifi-direct", "lan", "memory". */
  readonly name: string;
  /** Higher is preferred when a peer is reachable on several links. */
  readonly priority: number;
  /** Largest message send() accepts, in bytes. */
  readonly maxMessage: number;
  /** Start announcing and looking. Adverts whose tag differs are never reported. */
  start(advert: Advert, events: LinkEvents): Promise<void>;
  stop(): Promise<void>;
  /** Open a connection to a peer this link reported. */
  connect(sighting: PeerSighting): Promise<Channel>;
}

/** What the core is given: every link behind one face. */
export interface LinkSet {
  start(advert: Advert, events: LinkSetEvents): Promise<void>;
  stop(): Promise<void>;
}

export interface LinkSetEvents {
  /** A connection to a peer is open, on the best link available. One per peer at a time. */
  connected(channel: Channel): void;
  /** No link can run. */
  unavailable(reasons: Record<string, string>): void;
}
