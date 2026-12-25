/** Runs bundled scripts in an empty scope like JavaScriptCore's, and in one that has the web's globals. */
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ENTRY = "script";

/** The core next to this repository, until a release that knows background scripts is installed. */
const LOCAL_CORE = resolve("../../Wefter/packages/core/dist/index.js");
const hasBackgroundCore =
  existsSync(LOCAL_CORE) || existsSync("node_modules/@wefterjs/core/dist/internal/background-host.js");

async function bundle(script: string): Promise<string> {
  const result = await build({
    stdin: {
      contents: `import "./dist/runtime.js";\nimport "${ENTRY}";\nimport "./dist/ready.js";`,
      resolveDir: process.cwd(),
    },
    plugins: [
      {
        name: "script",
        setup(b) {
          b.onResolve({ filter: /^script$/ }, () => ({ path: ENTRY, namespace: "test", sideEffects: true }));
          b.onLoad({ filter: /.*/, namespace: "test" }, () => ({
            contents: `import { onTask, FinalError, sendToApp } from "./dist/worker.js";\n${script}`,
            resolveDir: process.cwd(),
          }));
        },
      },
    ],
    ...(existsSync(LOCAL_CORE) ? { alias: { "@wefterjs/core": LOCAL_CORE } } : {}),
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2020",
  });
  return result.outputFiles[0].text;
}

type Message = Record<string, any>;

async function start(script: string, full = false, globals: Record<string, unknown> = {}) {
  const sent: Message[] = [];
  const waiting: Array<() => void> = [];
  const context: Record<string, any> = vm.createContext(
    full
      ? { setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, AbortController, console }
      : { ...globals },
  );
  const timers = new Map<number, NodeJS.Timeout>();
  context.__wefterHost = {
    platform: "ios",
    environment: "development",
    randomBytes: (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => i)).toString("base64"),
    post(text: string) {
      const message = JSON.parse(text) as Message;
      if (message.type === "timer") {
        timers.set(
          message.id,
          setTimeout(() => receive({ type: "timer", id: message.id }), message.ms),
        );
      } else if (message.type === "timerClear") clearTimeout(timers.get(message.id));
      sent.push(message);
      waiting.splice(0).forEach((wake) => wake());
    },
  };
  const receive = (message: Message) => context.__wefterReceive?.(JSON.stringify(message));
  vm.runInContext(await bundle(script), context);
  const next = async (type: string): Promise<Message> => {
    for (;;) {
      const at = sent.findIndex((m) => m.type === type);
      if (at !== -1) return sent.splice(at, 1)[0];
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  };
  const run = (task = "t", extra: object = {}) =>
    receive({
      type: "run",
      task,
      context: {
        runId: "r",
        jobId: "j",
        trigger: "manual",
        attempt: 1,
        data: null,
        event: null,
        deadline: 0,
        ...extra,
      },
    });
  return { sent, next, receive, run, context };
}

describe.each([
  ["an empty engine", false],
  ["an engine with web globals", true],
])("a background script in %s", (_name, full) => {
  it("says it is ready and returns the task's result", async () => {
    const s = await start(
      `onTask("t", (c) => ({ job: c.jobId, sum: c.data.a + c.event.b, aborted: c.signal.aborted }));`,
      full,
    );
    await s.next("ready");
    s.run("t", { data: { a: 1 }, event: { b: 2 } });
    expect(await s.next("done")).toEqual({ type: "done", result: { job: "j", sum: 3, aborted: false } });
  });

  it("reports failures, and which may be tried again", async () => {
    const s = await start(
      `onTask("a", () => { throw new Error("x"); });
       onTask("b", async () => { throw new FinalError("stop"); });
       onTask("c", () => { throw { code: "MINE", message: "m" }; });
       onTask("d", () => { throw null; });`,
      full,
    );
    const outcome = async (task: string) => (s.run(task), s.next("failed"));
    expect(await outcome("a")).toMatchObject({ code: "TASK_FAILED", message: "x", retry: true });
    expect(await outcome("b")).toMatchObject({ message: "stop", retry: false });
    expect(await outcome("c")).toMatchObject({ code: "MINE", retry: true });
    expect(await outcome("d")).toMatchObject({ message: "null", retry: true });
    expect(await outcome("zz")).toMatchObject({ code: "TASK_NOT_FOUND", retry: false });
  });

  it("waits, repeats and stops timers", async () => {
    const s = await start(
      `onTask("t", () => new Promise((resolve) => {
        let n = 0;
        clearTimeout(setTimeout(() => resolve("wrong"), 5));
        const id = setInterval((step) => { n += step; if (n === 6) { clearInterval(id); resolve(n); } }, 4, 2);
      }));`,
      full,
    );
    s.run();
    expect((await s.next("done")).result).toBe(6);
  });

  it("fetches, whatever the status, and rejects without an answer", async () => {
    const s = await start(
      `onTask("t", async () => {
        const r = await fetch(new URL("/x?a=1", "https://e.com"), { method: "post", body: JSON.stringify({ é: 1 }), headers: { "Content-Type": "application/json", "X-A": "1" } });
        const copy = r.clone();
        const error = await fetch("https://e.com/down").catch((e) => e.name + ": " + e.message);
        return [r.ok, r.status, r.headers.get("X-B"), await r.json(), (await copy.arrayBuffer()).byteLength, error];
      });`,
      full,
    );
    s.run();
    const first = await s.next("fetch");
    expect(first).toMatchObject({
      url: "https://e.com/x?a=1",
      method: "POST",
      redirect: "follow",
      headers: { "content-type": "application/json", "x-a": "1" },
      body: Buffer.from('{"é":1}').toString("base64"),
    });
    s.receive({
      type: "fetchResult",
      id: first.id,
      ok: true,
      status: 404,
      statusText: "",
      url: first.url,
      headers: { "x-b": "2" },
      body: Buffer.from('"ü"').toString("base64"),
    });
    s.receive({ type: "fetchResult", id: (await s.next("fetch")).id, ok: false, message: "offline" });
    expect((await s.next("done")).result).toEqual([false, 404, "2", "ü", 4, "TypeError: offline"]);
  });

  it("refuses relative addresses and bodies on GET", async () => {
    const s = await start(
      `onTask("t", async () => [await fetch("/x").catch((e) => e.name), await fetch("https://e.com", { body: "x" }).catch((e) => e.name)]);`,
      full,
    );
    s.run();
    expect((await s.next("done")).result).toEqual(["TypeError", "TypeError"]);
  });

  it("stops requests when the time is up", async () => {
    const s = await start(
      `onTask("t", async ({ signal }) => { try { await fetch("https://e.com", { signal }); } catch (e) { return [e.name, signal.aborted]; } });`,
      full,
    );
    s.run();
    const { id } = await s.next("fetch");
    s.receive({ type: "abort" });
    expect((await s.next("fetchAbort")).id).toBe(id);
    expect((await s.next("done")).result).toEqual(["TimeoutError", true]);
    s.receive({ type: "fetchResult", id, ok: false, message: "late" });
  });

  it.skipIf(!hasBackgroundCore)("calls plugins through the core", async () => {
    const s = await start(
      `import { definePlugin, getPlatformInfo } from "@wefterjs/core";
       const Storage = definePlugin("storage", { get: true });
       onTask("t", async () => [getPlatformInfo().platform, await Storage.get({ key: "k" }), await Storage.get({ key: "x" }).catch((e) => [e.code, e.message])]);`,
      full,
    );
    s.run();
    const first = await s.next("call");
    expect(first).toMatchObject({ plugin: "storage", method: "get", payload: { key: "k" } });
    s.receive({ type: "callResult", id: first.id, ok: true, value: { value: "v" } });
    s.receive({ type: "callResult", id: (await s.next("call")).id, ok: false, code: "NOPE", message: "no" });
    expect((await s.next("done")).result).toEqual(["ios", { value: "v" }, ["NOPE", "no"]]);
  });

  it("logs and sends events to the app", async () => {
    const s = await start(
      `onTask("t", () => { console.log("a", { b: 1 }, undefined, null); console.error(new Error("bad")); sendToApp("p", 5); sendToApp("q"); });`,
      full,
    );
    s.run();
    expect(await s.next("log")).toEqual({ type: "log", level: "log", message: 'a {"b":1} undefined null' });
    expect((await s.next("log")).message).toContain("bad");
    expect(await s.next("event")).toEqual({ type: "event", name: "p", data: 5 });
    expect((await s.next("event")).data).toBeNull();
    expect((await s.next("done")).result).toBeNull();
  });
});

describe("an empty engine", () => {
  it("gets crypto, encoding and the other globals", async () => {
    const s = await start(
      `onTask("t", () => [crypto.randomUUID(), [...crypto.getRandomValues(new Uint8Array(3))], atob(btoa("hé")), new TextDecoder().decode(new TextEncoder().encode("é")), typeof performance.now(), self === globalThis, typeof queueMicrotask]);`,
    );
    s.run();
    expect((await s.next("done")).result).toEqual([
      "00010203-0405-4607-8809-0a0b0c0d0e0f",
      [0, 1, 2],
      "hé",
      "é",
      "number",
      true,
      "function",
    ]);
  });
});

it("adds randomUUID to a web view's crypto that lacks it", async () => {
  const crypto = { getRandomValues: (view: Uint8Array) => view.fill(255) };
  const s = await start(`onTask("t", () => crypto.randomUUID());`, false, { crypto });
  s.run();
  expect((await s.next("done")).result).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
});

it("refuses the same task name twice", async () => {
  await expect(start(`onTask("t", () => 1); onTask("t", () => 2);`)).rejects.toThrow(/registered twice/);
});
