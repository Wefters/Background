/** The messages between a background script and the native code that runs it. */

import type { TaskHandler } from "./worker.js";

/** What the script sends. */
export type ToNative =
  | { type: "ready" }
  | { type: "call"; id: number; plugin: string; method: string; payload: unknown }
  | {
      type: "fetch";
      id: number;
      url: string;
      method: string;
      headers: Record<string, string>;
      body: string | null;
      redirect: string;
    }
  | { type: "fetchAbort"; id: number }
  | { type: "timer"; id: number; ms: number }
  | { type: "timerClear"; id: number }
  | { type: "log"; level: string; message: string }
  | { type: "event"; name: string; data: unknown }
  | { type: "done"; result: unknown }
  | { type: "failed"; code: string; message: string; retry: boolean }
  /** Posted by the code the CLI puts around the script, when the script throws while loading. */
  | { type: "crash"; message: string };

/** What native code sends. */
export type FromNative =
  | {
      type: "run";
      task: string;
      context: {
        runId: string;
        jobId: string;
        trigger: string;
        attempt: number;
        data: unknown;
        event: unknown;
        deadline: number;
      };
    }
  | { type: "callResult"; id: number; ok: true; value: unknown }
  | { type: "callResult"; id: number; ok: false; code: string; message: string }
  | {
      type: "fetchResult";
      id: number;
      ok: true;
      status: number;
      statusText: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    }
  | { type: "fetchResult"; id: number; ok: false; message: string }
  | { type: "timer"; id: number }
  | { type: "abort" };

/** What native code puts in the script's global scope before loading it. */
export interface NativeHost {
  platform: "android" | "ios";
  environment: string;
  /** Sends a {@link ToNative} message, as JSON. */
  post(message: string): void;
  /** Random bytes as Base64, where the engine has no `crypto`. */
  randomBytes?(count: number): string;
}

interface BackgroundGlobals {
  __wefterHost: NativeHost;
  __wefterReceive?: (message: string) => void;
}

export const globals = globalThis as unknown as BackgroundGlobals;

const TASKS_KEY = Symbol.for("wefter.background.tasks.v1");

/** The registered tasks, shared by every bundled copy of this module. */
export function getTaskRegistry(): Map<string, TaskHandler> {
  const holder = globalThis as unknown as Record<symbol, Map<string, TaskHandler> | undefined>;
  return (holder[TASKS_KEY] ??= new Map());
}

/** Sends a message to native code. */
export function postToNative(message: ToNative): void {
  globals.__wefterHost?.post(JSON.stringify(message));
}
