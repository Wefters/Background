/**
 * Background jobs: work that runs on a timer, when something happens, or once when the phone is ready, even if
 * the app is closed. A job sends a request, runs a task from the app's background script, or calls another
 * plugin.
 *
 * The system decides when background work runs, so times are "not before". See the README for what each
 * platform allows.
 */

import { definePlugin, registerHook } from "@wefterjs/core";
import {
  checkEvent,
  readOneTimeJob,
  readScheduledJob,
  toJson,
  type JobRecord,
  type OneTimeJob,
  type ScheduledJob,
} from "./jobs.js";

export { MIN_INTERVAL_MS } from "./jobs.js";
export type {
  Duration,
  JobAction,
  JobNeeds,
  JobRequest,
  JobRetry,
  JobTrigger,
  OneTimeJob,
  ScheduledJob,
  SecretHeader,
  SystemEvent,
} from "./jobs.js";

/** How a run ended. */
export interface JobRun {
  /** The same for every try of one run, and sent as the `Idempotency-Key` header of requests. */
  runId: string;
  jobId: string;
  /** What started it: `schedule`, `enqueue`, `manual`, or the event's name. */
  trigger: string;
  /** Which try this was, from 1. */
  attempt: number;
  ok: boolean;
  /** Whether it failed and will be tried again. */
  willRetry: boolean;
  /** When the try started and ended, in milliseconds since 1970. */
  startedAt: number;
  finishedAt: number;
  /** The HTTP status, for requests that got an answer. */
  status?: number;
  /** What the task returned, when it is small enough to keep (4 KB). */
  result?: unknown;
  error?: { code: string; message: string };
}

/** A job and where it stands. */
export interface JobInfo {
  id: string;
  kind: "every" | "event" | "once";
  /** The interval of a repeating job, in milliseconds. */
  every?: number;
  /** The event of an event job. */
  event?: string;
  state: "waiting" | "running";
  /** Runs waiting for their time, the network or a retry. */
  pendingRuns: number;
  /** The earliest time of the next run, in milliseconds since 1970. The system may run it later. */
  nextRunAt?: number;
  lastRun?: JobRun;
}

/** Whether the system lets the app work in the background. */
export interface BackgroundStatus {
  /**
   * - `available`: as normal.
   * - `restricted`: the user or the system limits it (Background App Refresh is off, Low Power Mode on iOS,
   *   or the app is restricted on Android), so jobs mostly run while the app is open.
   */
  state: "available" | "restricted";
  /** Why it is restricted: `backgroundRefreshOff`, `lowPowerMode`, `backgroundRestricted` or `standby`. */
  reason?: string;
  /** Whether the app has a background script, which tasks need. */
  hasScript: boolean;
}

/** A line a background script wrote with `console`. */
export interface BackgroundLog {
  jobId: string;
  level: "log" | "info" | "warn" | "error" | "debug";
  message: string;
}

/** Stops listening. */
export interface BackgroundSubscription {
  remove(): void;
}

const native = definePlugin<{
  save: (options: { job: JobRecord }) => Promise<{ id: string; changed: boolean }>;
  run: (options: { id: string; data: unknown }) => Promise<{ runId: string }>;
  trigger: (options: { event: string; data: unknown }) => Promise<{ jobs: string[] }>;
  cancel: (options: { id: string }) => Promise<{ cancelled: boolean }>;
  cancelAll: () => Promise<{ success: true }>;
  list: () => Promise<{ jobs: JobInfo[] }>;
  history: (options: { id: string | null }) => Promise<{ runs: JobRun[] }>;
  getStatus: () => Promise<BackgroundStatus>;
}>("background", {
  save: true,
  run: true,
  trigger: true,
  cancel: true,
  cancelAll: true,
  list: true,
  history: true,
  getStatus: true,
});

/** A job id nobody else uses. */
function newId(): string {
  return `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The Background plugin. */
export const Background = {
  /**
   * Adds a job that runs again and again (`when: { every: "1h" }`) or each time an event happens
   * (`when: { on: "appForeground" }`), until it is cancelled.
   *
   * Call it at every app start if you like: a job that hasn't changed keeps its place, and `changed` is
   * `false`.
   *
   * @throws {WefterBridgeError} When the job isn't valid (`INTERVAL_TOO_SHORT`, `INVALID_ACTION`, …), needs a
   *   background script the app doesn't have (`NO_BACKGROUND_SCRIPT`), or uses an event the platform doesn't
   *   have (`UNSUPPORTED_TRIGGER`: `boot` on iOS).
   */
  async schedule(job: ScheduledJob): Promise<{ id: string; changed: boolean }> {
    return native.save({ job: readScheduledJob(job) });
  },

  /** Adds a job that runs once, as soon as its needs are met, and again only if it fails. */
  async enqueue(job: OneTimeJob): Promise<{ id: string }> {
    const { id } = await native.save({ job: readOneTimeJob(job, newId) });
    return { id };
  },

  /** Starts every job waiting for `event`. `data` reaches their tasks as `event`. Returns the jobs' ids. */
  async trigger(event: string, data?: unknown): Promise<{ jobs: string[] }> {
    return native.trigger({ event: checkEvent(event), data: toJson(data, "The event's data") });
  },

  /** Runs a job now, once its needs are met, without changing its schedule. Rejects `UNKNOWN_JOB`. */
  async run(id: string, data?: unknown): Promise<{ runId: string }> {
    return native.run({ id, data: toJson(data, "The data") });
  },

  /** Removes a job and stops it if it is running. */
  cancel(id: string): Promise<{ cancelled: boolean }> {
    return native.cancel({ id });
  },

  /** Removes every job. */
  async cancelAll(): Promise<void> {
    await native.cancelAll();
  },

  /** Every job, with its next and last run. */
  async list(): Promise<JobInfo[]> {
    return (await native.list()).jobs;
  },

  /** The last 100 runs, newest first, or those of one job. */
  async history(id?: string): Promise<JobRun[]> {
    return (await native.history({ id: id ?? null })).runs;
  },

  /** Whether the system lets the app work in the background now. */
  getStatus(): Promise<BackgroundStatus> {
    return native.getStatus();
  },
};

/** Calls `listener` after each try of a job that ends while the app is open. See `history` for the others. */
export function onJobFinished(listener: (run: JobRun) => void): BackgroundSubscription {
  return registerHook("background:finished", (data) => listener(data as JobRun));
}

/** Calls `listener` when a running task sends `name` with `sendToApp`, while the app is open. */
export function onTaskEvent<T = unknown>(name: string, listener: (data: T) => void): BackgroundSubscription {
  return registerHook("background:event", (event) => {
    const { name: sent, data } = event as { name: string; data: T };
    if (sent === name) listener(data);
  });
}

/** Calls `listener` with what tasks write to `console`, in debug builds, while the app is open. */
export function onBackgroundLog(listener: (log: BackgroundLog) => void): BackgroundSubscription {
  return registerHook("background:log", (data) => listener(data as BackgroundLog));
}
