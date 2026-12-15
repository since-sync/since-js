// The only source of time for the Bluetooth link, so tests can drive it.

export interface BleClock {
  now(): number;
  /** Call fn every ms milliseconds. Returns a function that stops it. */
  every(ms: number, fn: () => void): () => void;
}

export const systemClock: BleClock = {
  now: () => Date.now(),
  every(ms, fn) {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  },
};
