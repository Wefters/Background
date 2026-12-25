import { describe, expect, it } from "vitest";
import { BackgroundAbortController, BackgroundAbortSignal } from "../src/web/abort.js";
import { decodeUtf8, encodeUtf8, fromBase64, toBase64 } from "../src/web/encoding.js";
import { BackgroundURL, BackgroundURLSearchParams } from "../src/web/url.js";

const PARTS = [
  "href",
  "origin",
  "protocol",
  "username",
  "password",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
] as const;

describe("URL fallback, compared with the engine's own", () => {
  const absolute = [
    "https://example.com",
    "HTTPS://Example.COM:443/a/../b/./c?x=1#top",
    "http://user:p%40ss@example.com:8080/path/",
    "https://example.com/a b?q=ü ñ&z='1'#h h",
    "https://example.com/%7Euser/%zz",
    "http://[::1]:3000/x",
    "https://example.com?only=query",
    "https://example.com/a//b/../../c",
    "https://example.com/a/%2e%2e/b",
    "https:\\\\example.com\\x",
    "https://example.com/?a=1?b=2#x#y",
    "https://example.com/😀?e=😀#😀",
    "  https://example.com/trim  ",
    'https://example.com/{a}|"<>`^',
    "https://a:b:c@example.com/",
    "http://127.0.0.1:80/",
  ];
  it.each(absolute)("reads %s", (text) => {
    const ours = new BackgroundURL(text);
    const theirs = new URL(text);
    for (const part of PARTS) expect(ours[part], part).toBe(theirs[part]);
  });

  const relative = ["b", "../b", "/b", "?q=2", "#h", "", "//other.org/x", "./", "..", "b/c?x#y", "https://o.org/z"];
  it.each(relative)("resolves %j", (text) => {
    for (const base of ["https://example.com/a/x?q=1#z", "http://example.com:81/"]) {
      expect(new BackgroundURL(text, base).href).toBe(new URL(text, base).href);
    }
  });

  it.each(["", "nope", "/a", "https://", "https://a b/", "https://example.com:99999", "https://exa<mple.com"])(
    "refuses %j",
    (text) => {
      expect(() => new URL(text)).toThrow();
      expect(() => new BackgroundURL(text)).toThrow(TypeError);
      expect(BackgroundURL.canParse(text)).toBe(false);
    },
  );

  it("changes parts as the engine does", () => {
    const run = (url: URL | BackgroundURL) => {
      url.pathname = "x y/z?";
      url.searchParams.append("a b", "c&d");
      url.searchParams.set("e", "é");
      const first = url.href;
      url.search = "?k=v w";
      url.hash = "end";
      return [first, url.href, url.searchParams.get("k"), JSON.stringify({ url })];
    };
    expect(run(new BackgroundURL("https://e.com/?q=1"))).toEqual(run(new URL("https://e.com/?q=1")));
  });

  it("handles search params as the engine does", () => {
    const run = (Params: typeof URLSearchParams | typeof BackgroundURLSearchParams) => {
      const params = new Params("?a=1&b=2&a=3&c&d=%zz&e=x+y%20z&f=%E2%82%AC~!'()");
      params.set("a", "9");
      params.delete("b");
      params.append("z", "\u00e9 *-._~");
      params.sort();
      return [
        params.toString(),
        [...params],
        params.getAll("a"),
        params.has("b"),
        params.get("none"),
        [...params.keys()],
      ];
    };
    expect(run(BackgroundURLSearchParams)).toEqual(run(URLSearchParams));
    expect(new BackgroundURLSearchParams({ a: "1", b: "x y" }).toString()).toBe("a=1&b=x+y");
    expect(new BackgroundURLSearchParams([["a", "1"]]).toString()).toBe("a=1");
  });
});

describe("encoding fallbacks, compared with the engine's own", () => {
  it("encodes and decodes text", () => {
    for (const text of ["", "plain", "é€😀", "नमस्ते", "\ud800x", "a\u0000b"]) {
      expect([...encodeUtf8(text)]).toEqual([...new TextEncoder().encode(text)]);
      expect(decodeUtf8(encodeUtf8(text))).toBe(new TextDecoder().decode(new TextEncoder().encode(text)));
    }
  });
  it("replaces invalid bytes the same way, and drops the byte order mark", () => {
    const cases = [
      [0xff],
      [0xc3],
      [0xe2, 0x82],
      [0xe2, 0x82, 0x41],
      [0xf0, 0x9f, 0x98],
      [0xc0, 0x80],
      [0xed, 0xa0, 0x80],
      [0xef, 0xbb, 0xbf, 0x41],
    ];
    let seed = 7;
    for (let i = 0; i < 500; i++) {
      cases.push(Array.from({ length: 12 }, () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16) & 255));
    }
    for (const bytes of cases) {
      expect(decodeUtf8(new Uint8Array(bytes))).toBe(new TextDecoder().decode(new Uint8Array(bytes)));
    }
  });
  it("reads and writes Base64", () => {
    for (let length = 0; length < 70; length++) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 255);
      expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
      expect([...fromBase64(toBase64(bytes))]).toEqual([...bytes]);
    }
    expect(() => fromBase64("a$b=")).toThrow();
  });
});

describe("abort fallback", () => {
  it("tells listeners once", () => {
    const controller = new BackgroundAbortController();
    let calls = 0;
    const removed = () => (calls += 100);
    controller.signal.addEventListener("abort", () => calls++);
    controller.signal.addEventListener("abort", removed);
    controller.signal.removeEventListener("abort", removed);
    controller.abort();
    controller.abort();
    expect(calls).toBe(1);
    expect(() => controller.signal.throwIfAborted()).toThrowError(/aborted/);
    expect((controller.signal.reason as Error).name).toBe("AbortError");
  });
  it("joins signals and times out", async () => {
    const a = new BackgroundAbortController();
    const any = BackgroundAbortSignal.any([a.signal, new BackgroundAbortController().signal]);
    a.abort("why");
    expect(any.reason).toBe("why");
    const timed = BackgroundAbortSignal.timeout(5);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((timed.reason as Error).name).toBe("TimeoutError");
  });
});
