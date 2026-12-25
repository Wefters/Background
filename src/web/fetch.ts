/**
 * `fetch`, `Headers` and `Response` on top of the native HTTP client, the same on both platforms. There is no
 * page, so there are no cookies, no CORS checks and no relative addresses.
 */

import type { FromNative, ToNative } from "../protocol.js";
import { namedError } from "./abort.js";
import { decodeUtf8, encodeUtf8, fromBase64, toBase64, viewBytes } from "./encoding.js";

type HeadersInitLike = BackgroundHeaders | Record<string, string> | Iterable<readonly [string, string]>;

/** `Headers`, with names in lower case. */
export class BackgroundHeaders {
  private map = new Map<string, string>();
  constructor(init?: HeadersInitLike) {
    if (!init) return;
    const entries =
      Symbol.iterator in Object(init) ? (init as Iterable<readonly [string, string]>) : Object.entries(init);
    for (const [name, value] of entries) this.append(name, value);
  }
  append(name: string, value: string): void {
    const current = this.get(name);
    this.set(name, current === null ? value : `${current}, ${value}`);
  }
  delete(name: string): void {
    this.map.delete(name.toLowerCase());
  }
  get(name: string): string | null {
    return this.map.get(name.toLowerCase()) ?? null;
  }
  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }
  set(name: string, value: string): void {
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) throw new TypeError(`"${name}" is not a header name.`);
    this.map.set(name.toLowerCase(), String(value).trim());
  }
  forEach(callback: (value: string, name: string, headers: BackgroundHeaders) => void): void {
    for (const [name, value] of this) callback(value, name, this);
  }
  entries(): IterableIterator<[string, string]> {
    return [...this.map].sort(([a], [b]) => (a < b ? -1 : 1))[Symbol.iterator]();
  }
  keys(): IterableIterator<string> {
    return [...this.entries()].map(([name]) => name)[Symbol.iterator]();
  }
  values(): IterableIterator<string> {
    return [...this.entries()].map(([, value]) => value)[Symbol.iterator]();
  }
  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }
}

/** Reads a body as bytes, and gives the content type it implies. */
function readBody(body: unknown): { bytes: Uint8Array; type: string | null } {
  if (typeof body === "string") return { bytes: encodeUtf8(body), type: "text/plain;charset=UTF-8" };
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return { bytes: viewBytes(body), type: null };
  if (body instanceof URLSearchParams) {
    return { bytes: encodeUtf8(body.toString()), type: "application/x-www-form-urlencoded;charset=UTF-8" };
  }
  throw new TypeError("A background request can send text, bytes or URLSearchParams.");
}

interface ResponseInitLike {
  status?: number;
  statusText?: string;
  headers?: HeadersInitLike;
  url?: string;
}

/** `Response`, with its whole body already read. */
export class BackgroundResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: BackgroundHeaders;
  readonly url: string;
  readonly type = "default";
  readonly redirected: boolean = false;
  bodyUsed = false;
  private readonly bytes_: Uint8Array;

  constructor(body: unknown = null, init: ResponseInitLike = {}) {
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? "";
    this.headers = new BackgroundHeaders(init.headers);
    this.url = init.url ?? "";
    this.bytes_ = body === null || body === undefined ? new Uint8Array(0) : readBody(body).bytes;
  }

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  private take(): Uint8Array {
    if (this.bodyUsed) throw new TypeError("The body has already been read.");
    this.bodyUsed = true;
    return this.bytes_;
  }

  async text(): Promise<string> {
    return decodeUtf8(this.take());
  }
  async json(): Promise<any> {
    return JSON.parse(decodeUtf8(this.take()));
  }
  async bytes(): Promise<Uint8Array> {
    return this.take().slice();
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.take().slice().buffer as ArrayBuffer;
  }
  clone(): BackgroundResponse {
    if (this.bodyUsed) throw new TypeError("The body has already been read.");
    return new BackgroundResponse(this.bytes_, {
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
      url: this.url,
    });
  }
}

interface FetchInit {
  method?: string;
  headers?: HeadersInitLike;
  body?: unknown;
  signal?: AbortSignal | null;
  redirect?: "follow" | "error" | "manual";
}

type FetchResult = Extract<FromNative, { type: "fetchResult" }>;

/** Creates `fetch`, and the function that takes native answers. */
export function createFetch(post: (message: ToNative) => void) {
  let nextId = 1;
  const waiting = new Map<number, (result: FetchResult) => void>();

  /** Sends a request and resolves with the answer, whatever its status. */
  function fetch(input: string | { toString(): string }, init: FetchInit = {}): Promise<BackgroundResponse> {
    return new Promise((resolve, reject) => {
      const url = String(input);
      if (!/^https?:\/\//i.test(url)) {
        throw new TypeError(`"${url}" is not a full URL. A background script has no page to be relative to.`);
      }
      const method = (init.method ?? "GET").toUpperCase();
      const headers = new BackgroundHeaders(init.headers);
      let body: string | null = null;
      if (init.body !== undefined && init.body !== null) {
        if (method === "GET" || method === "HEAD") throw new TypeError(`A ${method} request can't have a body.`);
        const { bytes, type } = readBody(init.body);
        if (type && !headers.has("content-type")) headers.set("content-type", type);
        body = toBase64(bytes);
      }

      const signal = init.signal;
      if (signal?.aborted) throw signal.reason ?? namedError("AbortError", "The request was aborted.");
      const id = nextId++;
      const onAbort = () => {
        if (!waiting.delete(id)) return;
        post({ type: "fetchAbort", id });
        reject(signal!.reason ?? namedError("AbortError", "The request was aborted."));
      };
      signal?.addEventListener("abort", onAbort);
      waiting.set(id, (result) => {
        signal?.removeEventListener("abort", onAbort);
        if (!result.ok) {
          reject(new TypeError(result.message));
          return;
        }
        resolve(
          new BackgroundResponse(fromBase64(result.body), {
            status: result.status,
            statusText: result.statusText,
            headers: result.headers,
            url: result.url,
          }),
        );
      });
      post({
        type: "fetch",
        id,
        url,
        method,
        headers: Object.fromEntries(headers),
        body,
        redirect: init.redirect ?? "follow",
      });
    });
  }

  return {
    fetch,
    settle(result: FetchResult): void {
      const done = waiting.get(result.id);
      waiting.delete(result.id);
      done?.(result);
    },
  };
}
