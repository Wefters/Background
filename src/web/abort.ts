/** `AbortController` and `AbortSignal`, for engines without them. */

type Listener = ((event: { type: string; target: unknown }) => void) | { handleEvent(event: unknown): void };

/** An error with a name, as the DOM's `DOMException` gives. */
export function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

/** `AbortSignal` for engines without it. */
export class BackgroundAbortSignal {
  aborted = false;
  reason: unknown = undefined;
  onabort: ((event: unknown) => void) | null = null;
  private listeners: Array<{ listener: Listener; once: boolean }> = [];

  /** @internal */
  _abort(reason: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason ?? namedError("AbortError", "The operation was aborted.");
    const event = { type: "abort", target: this };
    this.onabort?.(event);
    for (const { listener } of [...this.listeners]) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
    this.listeners = [];
  }

  addEventListener(type: string, listener: Listener, options?: boolean | { once?: boolean }): void {
    if (type !== "abort" || this.listeners.some((l) => l.listener === listener)) return;
    this.listeners.push({ listener, once: typeof options === "object" && options.once === true });
  }

  removeEventListener(_type: string, listener: Listener): void {
    this.listeners = this.listeners.filter((l) => l.listener !== listener);
  }

  throwIfAborted(): void {
    if (this.aborted) throw this.reason;
  }

  static abort(reason?: unknown): BackgroundAbortSignal {
    const signal = new BackgroundAbortSignal();
    signal._abort(reason);
    return signal;
  }

  static timeout(ms: number): BackgroundAbortSignal {
    const signal = new BackgroundAbortSignal();
    setTimeout(() => signal._abort(namedError("TimeoutError", "The operation timed out.")), ms);
    return signal;
  }

  static any(signals: Iterable<BackgroundAbortSignal>): BackgroundAbortSignal {
    const result = new BackgroundAbortSignal();
    for (const signal of signals) {
      if (signal.aborted) {
        result._abort(signal.reason);
        break;
      }
      signal.addEventListener("abort", () => result._abort(signal.reason), { once: true });
    }
    return result;
  }
}

/** `AbortController` for engines without it. */
export class BackgroundAbortController {
  readonly signal = new BackgroundAbortSignal();
  abort(reason?: unknown): void {
    this.signal._abort(reason);
  }
}
