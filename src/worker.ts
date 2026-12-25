/**
 * What a background script uses: the file named by `background.entry` in `wefter.config.json`. It runs with no
 * page, starts fresh for every run, and registers its tasks at the top level.
 */

import { getTaskRegistry, postToNative } from "./protocol.js";

/** What a task knows about its run. */
export interface TaskContext<Data = unknown, Event = unknown> {
  runId: string;
  jobId: string;
  /** What started it: `schedule`, `enqueue`, `manual`, or the event's name. */
  trigger: string;
  /** Which try this is, from 1. */
  attempt: number;
  /** The job's `data`. */
  data: Data;
  /** What was passed to `Background.trigger` or `Background.run`, or `null`. */
  event: Event;
  /** Aborted when the time is up. Pass it to `fetch`, and stop what you are doing. */
  signal: AbortSignal;
  /** When the time is up, in milliseconds since 1970. */
  deadline: number;
}

/** A task. What it returns is kept with the run; throwing makes the run fail and be tried again. */
export type TaskHandler<Data = any, Event = any> = (context: TaskContext<Data, Event>) => unknown;

/** Throw this from a task to fail the run without trying again. */
export class FinalError extends Error {
  readonly retry = false;

  constructor(message: string) {
    super(message);
    this.name = "FinalError";
  }
}

/**
 * Registers the task jobs name with `run: { task: name }`.
 *
 * @example
 * onTask("refreshFeed", async ({ signal }) => {
 *   const feed = await fetch("https://api.example.com/feed", { signal }).then((r) => r.json());
 *   await Storage.set({ key: "feed", value: feed });
 * });
 */
export function onTask<Data = any, Event = any>(name: string, handler: TaskHandler<Data, Event>): void {
  const tasks = getTaskRegistry();
  if (tasks.has(name)) throw new Error(`The task "${name}" is registered twice.`);
  tasks.set(name, handler as TaskHandler);
}

/** Sends an event to the page, for `onTaskEvent`. Nothing happens when the app isn't open. */
export function sendToApp(name: string, data?: unknown): void {
  postToNative({ type: "event", name, data: data ?? null });
}
