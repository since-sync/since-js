// Small helpers for abort signals that also work where AbortController is a
// polyfill. React Native's AbortController (the abort-controller package)
// ignores the reason given to abort() and leaves signal.reason undefined.
// A rejection with undefined would read as success in the cycle, so every
// place that rethrows a signal's reason goes through these.

// abortWith aborts ctl with reason, and makes sure signal.reason holds it
// even where the platform dropped it.
export function abortWith(ctl: AbortController, reason: unknown): void {
  ctl.abort(reason);
  if ((ctl.signal as { reason?: unknown }).reason === undefined) {
    try {
      Object.defineProperty(ctl.signal, "reason", { value: reason, configurable: true });
    } catch {
      // A frozen signal keeps the fallback in abortReason.
    }
  }
}

// abortReason is what to throw for an aborted signal: its reason, or an
// AbortError when the platform or the app's controller gave none.
export function abortReason(signal: AbortSignal): unknown {
  const r = (signal as { reason?: unknown }).reason;
  if (r !== undefined) return r;
  const e = new Error("the sync was aborted");
  e.name = "AbortError";
  return e;
}
