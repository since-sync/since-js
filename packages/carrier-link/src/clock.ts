// Time and timers, passed in so that tests can run on a fake clock and
// finish instantly. Manager, stream and Bluetooth links all use this one type.

export interface Clock {
  /** Milliseconds, only ever compared with other values from the same clock. */
  now(): number;
  /** Runs fn once after ms. Returns a handle for clearTimeout. */
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The real clock, backed by Date.now and the global timers. */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};
