/**
 * Prepares the global scope of a background script and runs its task. The CLI loads this module first, before
 * the app's script, in both engines: a hidden web view on Android and JavaScriptCore on iOS.
 *
 * `fetch`, `console` and timers are replaced on both, so they behave the same; everything else is only added where the
 * engine doesn't have it.
 */

import { getTaskRegistry, globals, postToNative, type FromNative } from "./protocol.js";
import { BackgroundAbortController, BackgroundAbortSignal, namedError } from "./web/abort.js";
import { BackgroundTextDecoder, BackgroundTextEncoder, fromBase64, toBase64 } from "./web/encoding.js";
import { BackgroundHeaders, BackgroundResponse, createFetch } from "./web/fetch.js";
import { BackgroundURL, BackgroundURLSearchParams } from "./web/url.js";

const scope = globalThis as unknown as Record<string, unknown>;

/** Adds a global the engine doesn't have. */
function add(name: string, value: unknown): void {
  if (scope[name] === undefined) scope[name] = value;
}

/** Text for a console argument. */
function describe(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error)
    return value.stack?.includes(value.message) ? value.stack : `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Timers: native code waits and answers with the timer's id. */
function createTimers() {
  let nextId = 1;
  const callbacks = new Map<number, { run: () => void; every: number | null }>();
  const start = (callback: (...args: unknown[]) => void, ms: unknown, every: boolean, args: unknown[]) => {
    const id = nextId++;
    const wait = Math.max(0, Number(ms) || 0);
    callbacks.set(id, { run: () => callback(...args), every: every ? Math.max(4, wait) : null });
    postToNative({ type: "timer", id, ms: wait });
    return id;
  };
  const clear = (id?: number) => {
    if (id !== undefined && callbacks.delete(id)) postToNative({ type: "timerClear", id });
  };
  return {
    setTimeout: (callback: () => void, ms?: number, ...args: unknown[]) => start(callback, ms, false, args),
    setInterval: (callback: () => void, ms?: number, ...args: unknown[]) => start(callback, ms, true, args),
    clear,
    fire(id: number): void {
      const timer = callbacks.get(id);
      if (!timer) return;
      if (timer.every === null) callbacks.delete(id);
      else postToNative({ type: "timer", id, ms: timer.every });
      timer.run();
    },
  };
}

/** A version 4 UUID from 16 random bytes. */
function toUuid(b: Uint8Array): string {
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `crypto.randomUUID` and `getRandomValues` from native random bytes. */
function createCrypto(randomBytes: (count: number) => string) {
  const bytes = (count: number) => fromBase64(randomBytes(count));
  return {
    getRandomValues<T extends ArrayBufferView>(view: T): T {
      new Uint8Array(view.buffer, view.byteOffset, view.byteLength).set(bytes(view.byteLength));
      return view;
    },
    randomUUID: () => toUuid(bytes(16)),
  };
}

/** Calls to plugins, waiting for native code to answer. */
function createCalls() {
  let nextId = 1;
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
  return {
    invoke: (plugin: string, method: string, payload: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        postToNative({ type: "call", id, plugin, method, payload: payload ?? {} });
      }),
    settle(result: Extract<FromNative, { type: "callResult" }>): void {
      const call = waiting.get(result.id);
      waiting.delete(result.id);
      if (result.ok) call?.resolve(result.value);
      else call?.reject({ code: result.code, message: result.message });
    },
  };
}

/** Runs the task a job names, and reports how it ended, once. */
async function runTask(message: Extract<FromNative, { type: "run" }>, signal: AbortSignal): Promise<void> {
  const handler = getTaskRegistry().get(message.task);
  if (!handler) {
    const known = [...getTaskRegistry().keys()].map((name) => `"${name}"`).join(", ") || "none";
    postToNative({
      type: "failed",
      code: "TASK_NOT_FOUND",
      message: `The background script has no task "${message.task}" (it has: ${known}).`,
      retry: false,
    });
    return;
  }
  try {
    const result = await handler({ ...message.context, signal });
    let kept: unknown = null;
    try {
      kept = JSON.parse(JSON.stringify(result ?? null));
    } catch {
      console.warn(`The result of "${message.task}" can't be saved as JSON, so it is dropped.`);
    }
    postToNative({ type: "done", result: kept });
  } catch (error) {
    const { code, message: text, retry } = (error ?? {}) as { code?: unknown; message?: unknown; retry?: unknown };
    postToNative({
      type: "failed",
      code: typeof code === "string" && code !== "" ? code : "TASK_FAILED",
      message: typeof text === "string" ? text : String(error),
      retry: retry !== false,
    });
  }
}

/** Sets everything up. Does nothing outside a background script. */
export function installRuntime(): void {
  const host = globals.__wefterHost;
  if (!host) return;

  // Always native: a hidden web view slows its own timers down, and JavaScriptCore has none.
  const timers = createTimers();
  scope.setTimeout = timers.setTimeout;
  scope.setInterval = timers.setInterval;
  scope.clearTimeout = timers.clear;
  scope.clearInterval = timers.clear;

  add("self", globalThis);
  add("queueMicrotask", (callback: () => void) => void Promise.resolve().then(callback));
  add("TextEncoder", BackgroundTextEncoder);
  add("TextDecoder", BackgroundTextDecoder);
  add("btoa", (text: string) => {
    const bytes = Uint8Array.from(String(text), (c) => {
      const code = c.charCodeAt(0);
      if (code > 255) throw namedError("InvalidCharacterError", "btoa only takes characters up to U+00FF.");
      return code;
    });
    return toBase64(bytes);
  });
  add("atob", (text: string) => Array.from(fromBase64(String(text)), (byte) => String.fromCharCode(byte)).join(""));
  add("AbortSignal", BackgroundAbortSignal);
  add("AbortController", BackgroundAbortController);
  add("URLSearchParams", BackgroundURLSearchParams);
  add("URL", BackgroundURL);
  if (scope.crypto === undefined && host.randomBytes) scope.crypto = createCrypto((n) => host.randomBytes!(n));
  // Android's web view only has it on pages it calls secure, and a page without an address isn't one.
  const webCrypto = scope.crypto as Crypto | undefined;
  if (webCrypto && !webCrypto.randomUUID) {
    Object.defineProperty(webCrypto, "randomUUID", {
      value: () => toUuid(webCrypto.getRandomValues(new Uint8Array(16))),
    });
  }
  if (scope.performance === undefined) {
    const start = Date.now();
    scope.performance = { now: () => Date.now() - start, timeOrigin: start };
  }

  const log =
    (level: string) =>
    (...args: unknown[]) =>
      postToNative({ type: "log", level, message: args.map(describe).join(" ").slice(0, 8000) });
  scope.console = {
    ...(scope.console as object | undefined),
    log: log("log"),
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    debug: log("debug"),
  };

  const http = createFetch(postToNative);
  scope.fetch = http.fetch;
  scope.Headers = BackgroundHeaders;
  scope.Response = BackgroundResponse;

  const calls = createCalls();
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("wefter.background.host.v1")] = {
    platform: host.platform,
    environment: host.environment,
    invoke: calls.invoke,
  };

  const controller = new AbortController();
  globals.__wefterReceive = (text) => {
    const message = JSON.parse(text) as FromNative;
    switch (message.type) {
      case "run":
        void runTask(message, controller.signal);
        break;
      case "callResult":
        calls.settle(message);
        break;
      case "fetchResult":
        http.settle(message);
        break;
      case "timer":
        timers.fire(message.id);
        break;
      case "abort":
        controller.abort(namedError("TimeoutError", "The background run is out of time."));
        break;
    }
  };
}

installRuntime();
