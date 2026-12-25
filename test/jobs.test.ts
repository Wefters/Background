import { describe, expect, it } from "vitest";
import { parseDuration, readOneTimeJob, readScheduledJob, toJson, type JobRecord } from "../src/jobs.js";

const task = { task: "t" };
const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return "no error";
};
const schedule = (extra: object = {}) =>
  readScheduledJob({ id: "a", when: { every: "15m" }, run: task, ...extra } as never);
const request = (r: object) =>
  schedule({ run: { request: r } }).action as Extract<JobRecord["action"], { type: "request" }>;

describe("durations", () => {
  it("reads numbers and text", () => {
    expect([1500, "30s", "15m", "1.5h", "2d", " 5 ms "].map((v) => parseDuration(v, "x"))).toEqual([
      1500, 30_000, 900_000, 5_400_000, 172_800_000, 5,
    ]);
  });
  it.each([-1, NaN, Infinity, "", "5", "1 week", null])("refuses %s", (value) => {
    expect(code(() => parseDuration(value as never, "x"))).toBe("INVALID_DURATION");
  });
});

describe("jobs", () => {
  it("fills in the defaults", () => {
    expect(schedule()).toEqual({
      id: "a",
      kind: "every",
      everyMs: 900_000,
      delayMs: 0,
      event: "",
      network: "none",
      charging: false,
      timeoutMs: 25_000,
      attempts: 3,
      backoff: "exponential",
      backoffMs: 30_000,
      action: { type: "task", task: "t", data: null },
    });
  });
  it("reads event and one-time jobs", () => {
    expect(schedule({ when: { on: "boot" } })).toMatchObject({ kind: "event", event: "boot", everyMs: 0 });
    expect(readOneTimeJob({ run: task, after: "1m" }, () => "made-up")).toMatchObject({
      id: "made-up",
      kind: "once",
      delayMs: 60_000,
    });
  });
  it("gives the same record for the same job, so it isn't scheduled again", () => {
    expect(JSON.stringify(schedule())).toBe(JSON.stringify(schedule()));
  });
  it("prepares requests", () => {
    expect(
      request({
        url: "https://e.com",
        method: "post",
        headers: { Authorization: { secret: "k", prefix: "Bearer " } },
        body: { a: 1 },
        saveTo: "s",
      }),
    ).toEqual({
      type: "request",
      url: "https://e.com/",
      method: "POST",
      headers: { Authorization: { secret: "k", prefix: "Bearer " }, "Content-Type": "application/json" },
      body: '{"a":1}',
      saveTo: "s",
    });
    expect(request({ url: "https://e.com", method: "PUT", body: "raw" })).toMatchObject({ body: "raw", headers: {} });
    expect(schedule({ run: { request: { url: "https://e.com" } } }).network).toBe("any");
  });
  it("prepares plugin calls", () => {
    expect(
      schedule({ run: { plugin: "storage", method: "set", payload: { key: "a", value: undefined } } }).action,
    ).toEqual({
      type: "plugin",
      plugin: "storage",
      method: "set",
      payload: { key: "a" },
    });
  });
  it.each([
    ["INVALID_JOB_ID", { id: "" }],
    ["INVALID_JOB_ID", { id: "a b" }],
    ["INVALID_JOB_ID", { id: undefined }],
    ["INTERVAL_TOO_SHORT", { when: { every: "14m" } }],
    ["INVALID_TRIGGER", { when: undefined }],
    ["INVALID_EVENT", { when: { on: " " } }],
    ["INVALID_ACTION", { run: {} }],
    ["INVALID_ACTION", { run: undefined }],
    ["INVALID_ACTION", { run: { plugin: "storage" } }],
    ["INVALID_URL", { run: { request: { url: "/api" } } }],
    ["INVALID_URL", { run: { request: { url: "file:///etc" } } }],
    ["INVALID_HEADER", { run: { request: { url: "https://e.com", headers: { "a b": "x" } } } }],
    ["INVALID_HEADER", { run: { request: { url: "https://e.com", headers: { a: { secret: "" } } } } }],
    ["INVALID_BODY", { run: { request: { url: "https://e.com", body: "x" } } }],
    ["INVALID_NEEDS", { needs: { network: "wifi" } }],
    ["INVALID_RETRY", { retry: { attempts: 0 } }],
    ["INVALID_RETRY", { retry: { backoff: "none" } }],
    ["INVALID_TIMEOUT", { timeout: "10m" }],
    ["INVALID_DATA", { run: { task: "t", data: 1n } }],
    ["JOB_TOO_LARGE", { run: { task: "t", data: "x".repeat(300_000) } }],
  ])("rejects with %s", (expected, extra) => {
    expect(code(() => schedule(extra))).toBe(expected);
  });
  it("keeps JSON values", () => {
    expect(toJson(undefined, "x")).toBeNull();
    expect(toJson({ d: new Date(0) }, "x")).toEqual({ d: "1970-01-01T00:00:00.000Z" });
  });
});
