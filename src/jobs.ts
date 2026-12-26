/**
 * Turns the jobs an app describes into the plain form native code stores, and checks them first, so a
 * mistake is reported where it was made and not hours later in the background.
 */

import { WefterBridgeError, type WefterErrorCode } from "@wefterjs/core";

/** A length of time: milliseconds, or text such as `"30s"`, `"15m"`, `"1h"` or `"2d"`. */
export type Duration = number | string;

/**
 * Things that can start a job by themselves. Any other name is an event of your own.
 *
 * - `appStart`, `appForeground`, `appBackground`: the user opens or leaves the app.
 * - `boot`: the phone started. Android only.
 * - `push`: a silent message from your server arrived (`@wefterjs/push-notification`). The run's data is `{ data, link }`.
 * - `notificationAction`: the user pressed a notification's button that doesn't open the app
 *   (`@wefterjs/notifications`). The run's data is `{ id, actionId, input, data, link, source }`, and
 *   `onNotificationAction` isn't called.
 */
export type SystemEvent = "appStart" | "appForeground" | "appBackground" | "boot" | "push" | "notificationAction";

/** When a scheduled job runs: again and again, or each time an event happens. */
export type JobTrigger =
  | {
      /** The shortest time between runs, at least 15 minutes. The system often waits longer, above all iOS. */
      every: Duration;
    }
  | {
      /** The event that starts the job: a {@link SystemEvent}, or a name passed to `Background.trigger`. */
      on: SystemEvent | (string & {});
    };

/** What must be true before the job runs. */
export interface JobNeeds {
  /** `any` connection, or an `unmetered` one such as Wi-Fi. Requests need `any` unless told otherwise. */
  network?: "none" | "any" | "unmetered";
  /** Only while the device is charging. */
  charging?: boolean;
}

/** A header value read from SecureStorage when the request is sent, so it is never saved with the job. */
export interface SecretHeader {
  /** The SecureStorage key. */
  secret: string;
  /** Text put before the value, such as `"Bearer "`. */
  prefix?: string;
}

/** An HTTP request sent by native code. */
export interface JobRequest {
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string | SecretHeader>;
  /** Text as it is, or any other value as JSON. */
  body?: unknown;
  /** Stores the response body in the Storage plugin under this key. */
  saveTo?: string;
}

/** What a job does. */
export type JobAction =
  | {
      /** A task registered with `onTask` in the background script. */
      task: string;
      /** Passed to the task. */
      data?: unknown;
    }
  | { request: JobRequest }
  | {
      /** A method another plugin lists in `backgroundMethods`. */
      plugin: string;
      method: string;
      payload?: Record<string, unknown>;
    };

/** What happens when a run fails. */
export interface JobRetry {
  /** Tries in total, the first one included. Default 3; 1 turns retrying off. */
  attempts?: number;
  /** Whether the wait doubles after each try (the default) or stays the same. */
  backoff?: "exponential" | "fixed";
  /** The wait before the second try, at least 10 seconds. Default 30 seconds. */
  delay?: Duration;
}

/** What every job has. */
interface JobBase {
  needs?: JobNeeds;
  run: JobAction;
  retry?: JobRetry;
  /** The longest a run may take. Default 25 seconds, as iOS gives about 30; at most 9 minutes. */
  timeout?: Duration;
}

/** A job that stays until it is cancelled. */
export interface ScheduledJob extends JobBase {
  /** The job's name. Scheduling the same name again changes the job. */
  id: string;
  when: JobTrigger;
}

/** A job that runs once. */
export interface OneTimeJob extends JobBase {
  /** The job's name, made up when left out. Enqueueing the same name again replaces a job still waiting. */
  id?: string;
  /** The shortest time to wait first. */
  after?: Duration;
}

/** The stored form of a job, the same on both platforms. */
export interface JobRecord {
  id: string;
  kind: "every" | "event" | "once";
  everyMs: number;
  delayMs: number;
  event: string;
  network: "none" | "any" | "unmetered";
  charging: boolean;
  timeoutMs: number;
  attempts: number;
  backoff: "exponential" | "fixed";
  backoffMs: number;
  action: ActionRecord;
}

/** The stored form of what a job does. */
export type ActionRecord =
  | { type: "task"; task: string; data: unknown }
  | {
      type: "request";
      url: string;
      method: string;
      headers: Record<string, string | SecretHeader>;
      body: string | null;
      saveTo: string | null;
    }
  | { type: "plugin"; plugin: string; method: string; payload: Record<string, unknown> };

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const MINUTE = UNITS.m;
/** Android's shortest repeat, used on both platforms so a job means the same on each. */
export const MIN_INTERVAL_MS = 15 * MINUTE;
const MAX_TIMEOUT_MS = 9 * MINUTE;
/** Job data is written to disk and read back on every run, so it stays small. */
export const MAX_JOB_BYTES = 256 * 1024;

/** Throws the kind of error a failed native call throws. */
export function fail(code: string, message: string): never {
  throw new WefterBridgeError(code as WefterErrorCode, message);
}

/** Reads a {@link Duration} as milliseconds. */
export function parseDuration(value: Duration, name: string): number {
  if (typeof value === "number") {
    if (Number.isFinite(value) && value >= 0) return Math.round(value);
  } else if (typeof value === "string") {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/.exec(value);
    if (match) return Math.round(Number(match[1]) * UNITS[match[2]]);
  }
  return fail("INVALID_DURATION", `"${name}" must be milliseconds or text such as "30s", "15m", "1h" or "2d".`);
}

function checkId(id: unknown): string {
  if (typeof id !== "string" || !/^[\w.:-]{1,128}$/.test(id)) {
    fail("INVALID_JOB_ID", 'A job id is 1 to 128 letters, digits, ".", "_", ":" or "-".');
  }
  return id;
}

/** Checks an event name: anything short, as it is only compared. */
export function checkEvent(name: unknown): string {
  if (typeof name !== "string" || name.trim() === "" || name.length > 128) {
    fail("INVALID_EVENT", "An event name is 1 to 128 characters.");
  }
  return name;
}

/** The value as JSON would keep it, or an error when it can't be saved. */
export function toJson(value: unknown, name: string): unknown {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    if (text !== undefined) return JSON.parse(text) as unknown;
  } catch {
    // Reported below, with the name of what couldn't be saved.
  }
  return fail("INVALID_DATA", `${name} can't be saved as JSON.`);
}

function readRequest(request: JobRequest): ActionRecord {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return fail("INVALID_URL", `"${String(request.url)}" is not a full URL. A job has no page to be relative to.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    fail("INVALID_URL", "A job can only request https addresses.");
  }
  const method = (request.method ?? "GET").toUpperCase();
  const headers: Record<string, string | SecretHeader> = {};
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) fail("INVALID_HEADER", `"${name}" is not a header name.`);
    if (typeof value === "string") headers[name] = value;
    else if (value && typeof value.secret === "string" && value.secret !== "") {
      headers[name] = { secret: value.secret, prefix: value.prefix ?? "" };
    } else fail("INVALID_HEADER", `Header "${name}" must be text or { secret: "key" }.`);
  }

  let body: string | null = null;
  if (request.body !== undefined && request.body !== null) {
    if (method === "GET" || method === "HEAD") fail("INVALID_BODY", `A ${method} request can't have a body.`);
    if (typeof request.body === "string") body = request.body;
    else {
      body = JSON.stringify(toJson(request.body, "The request body"));
      if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
    }
  }
  return { type: "request", url: url.href, method, headers, body, saveTo: request.saveTo ?? null };
}

function readAction(run: JobAction): ActionRecord {
  if (run && "task" in run && typeof run.task === "string" && run.task !== "") {
    return { type: "task", task: run.task, data: toJson(run.data, "The task's data") };
  }
  if (run && "request" in run && run.request) return readRequest(run.request);
  if (run && "plugin" in run && run.plugin && run.method) {
    const payload = toJson(run.payload ?? {}, "The plugin's payload") as Record<string, unknown>;
    return { type: "plugin", plugin: run.plugin, method: run.method, payload };
  }
  return fail("INVALID_ACTION", '"run" needs a "task", a "request", or a "plugin" and "method".');
}

/** Checks the parts every job has. */
function readBase(id: string, job: JobBase): Omit<JobRecord, "kind" | "everyMs" | "delayMs" | "event"> {
  const action = readAction(job.run);
  const network = job.needs?.network ?? (action.type === "request" ? "any" : "none");
  if (!["none", "any", "unmetered"].includes(network)) {
    fail("INVALID_NEEDS", '"needs.network" is "none", "any" or "unmetered".');
  }
  const attempts = job.retry?.attempts ?? 3;
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 20) {
    fail("INVALID_RETRY", '"retry.attempts" is a whole number from 1 to 20.');
  }
  const backoff = job.retry?.backoff ?? "exponential";
  if (backoff !== "exponential" && backoff !== "fixed") {
    fail("INVALID_RETRY", '"retry.backoff" is "exponential" or "fixed".');
  }
  const timeoutMs = parseDuration(job.timeout ?? 25_000, "timeout");
  if (timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) {
    fail("INVALID_TIMEOUT", '"timeout" is between 1 second and 9 minutes.');
  }
  return {
    id,
    network,
    charging: job.needs?.charging === true,
    timeoutMs,
    attempts,
    backoff,
    backoffMs: Math.max(10_000, parseDuration(job.retry?.delay ?? 30_000, "retry.delay")),
    action,
  };
}

/** Fails when a job is too big to store. */
function checkSize(record: JobRecord): JobRecord {
  if (JSON.stringify(record).length > MAX_JOB_BYTES) {
    fail("JOB_TOO_LARGE", "A job can hold 256 KB. Store larger data with the Storage plugin and pass its key.");
  }
  return record;
}

/** Checks a scheduled job and gives its stored form. */
export function readScheduledJob(job: ScheduledJob): JobRecord {
  const base = readBase(checkId(job?.id), job);
  const when = job.when;
  if (when && "every" in when) {
    const everyMs = parseDuration(when.every, "when.every");
    if (everyMs < MIN_INTERVAL_MS) {
      fail("INTERVAL_TOO_SHORT", "The system doesn't run background work more often than every 15 minutes.");
    }
    return checkSize({ ...base, kind: "every", everyMs, delayMs: 0, event: "" });
  }
  if (when && "on" in when) {
    return checkSize({ ...base, kind: "event", everyMs: 0, delayMs: 0, event: checkEvent(when.on) });
  }
  return fail("INVALID_TRIGGER", '"when" needs "every" or "on".');
}

/** Checks a one-time job and gives its stored form. */
export function readOneTimeJob(job: OneTimeJob, newId: () => string): JobRecord {
  const base = readBase(checkId(job?.id ?? newId()), job);
  return checkSize({
    ...base,
    kind: "once",
    everyMs: 0,
    delayMs: parseDuration(job.after ?? 0, "after"),
    event: "",
  });
}
