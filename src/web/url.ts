/**
 * `URL` and `URLSearchParams` for engines without them. It covers web addresses as background work uses them:
 * absolute URLs, relative ones with a base, and changing any part. Host names outside ASCII must already be
 * written in Punycode.
 */

const DEFAULT_PORTS: Record<string, string> = {
  "http:": "80",
  "https:": "443",
  "ws:": "80",
  "wss:": "443",
  "ftp:": "21",
};

/** Percent-encodes what `keep` doesn't match, leaving encoded parts as they are. */
function encode(text: string, keep: RegExp): string {
  let out = "";
  for (const character of text) {
    if (keep.test(character)) out += character;
    else {
      const code = character.codePointAt(0)!;
      out +=
        code >= 0xd800 && code <= 0xdfff
          ? "%EF%BF%BD"
          : encodeURIComponent(character).replace(
              /^[!'()*~]$/,
              (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
            );
    }
  }
  return out;
}

const PATH = /[!$%&'()*+,\-./0-9:;=@A-Z[\\\]_a-z|~]/;
const QUERY = /[!$%&()*+,\-./0-9:;=?@A-Z[\\\]^_`a-z{|}~]/;
const HASH = /[!#$%&'()*+,\-./0-9:;=?@A-Z[\\\]^_a-z{|}~]/;
const USERINFO = /[!$%&'()*+,\-.0-9A-Z_a-z~]/;

/** Encodes one form value: letters, digits and `*-._` stay, and a space becomes `+`. */
function encodeForm(text: string): string {
  return [...text]
    .map((c) => (/[A-Za-z0-9*\-._]/.test(c) ? c : c === " " ? "+" : encode(c, /[A-Za-z0-9*\-._]/)))
    .join("");
}

function decodeForm(text: string): string {
  const spaced = text.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced.replace(/(%[0-9a-f]{2})+/gi, (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return "\ufffd";
      }
    });
  }
}

type ParamsInit = string | Record<string, string> | Iterable<readonly [string, string]>;

/** `URLSearchParams` for engines without it. */
export class BackgroundURLSearchParams {
  private pairs: Array<[string, string]> = [];
  /** @internal Called after each change, so a URL follows its `searchParams`. */
  _onChange: (() => void) | null = null;

  constructor(init: ParamsInit = "") {
    if (typeof init === "string") this._parse(init);
    else if (Symbol.iterator in Object(init)) {
      for (const [name, value] of init as Iterable<readonly [string, string]>) this.pairs.push([`${name}`, `${value}`]);
    } else for (const [name, value] of Object.entries(init)) this.pairs.push([name, `${value}`]);
  }

  /** @internal */
  _parse(query: string): void {
    this.pairs = query
      .replace(/^\?/, "")
      .split("&")
      .filter((part) => part !== "")
      .map((part) => {
        const at = part.indexOf("=");
        return at === -1 ? [decodeForm(part), ""] : [decodeForm(part.slice(0, at)), decodeForm(part.slice(at + 1))];
      });
  }

  get size(): number {
    return this.pairs.length;
  }
  append(name: string, value: string): void {
    this.pairs.push([`${name}`, `${value}`]);
    this._onChange?.();
  }
  delete(name: string): void {
    this.pairs = this.pairs.filter(([n]) => n !== name);
    this._onChange?.();
  }
  get(name: string): string | null {
    return this.pairs.find(([n]) => n === name)?.[1] ?? null;
  }
  getAll(name: string): string[] {
    return this.pairs.filter(([n]) => n === name).map(([, value]) => value);
  }
  has(name: string): boolean {
    return this.pairs.some(([n]) => n === name);
  }
  set(name: string, value: string): void {
    const first = this.pairs.find(([n]) => n === name);
    if (first) {
      first[1] = `${value}`;
      this.pairs = this.pairs.filter((pair) => pair === first || pair[0] !== name);
    } else this.pairs.push([`${name}`, `${value}`]);
    this._onChange?.();
  }
  sort(): void {
    this.pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    this._onChange?.();
  }
  forEach(callback: (value: string, name: string, params: BackgroundURLSearchParams) => void): void {
    for (const [name, value] of this.pairs) callback(value, name, this);
  }
  entries(): IterableIterator<[string, string]> {
    return this.pairs.map(([n, v]): [string, string] => [n, v])[Symbol.iterator]();
  }
  keys(): IterableIterator<string> {
    return this.pairs.map(([name]) => name)[Symbol.iterator]();
  }
  values(): IterableIterator<string> {
    return this.pairs.map(([, value]) => value)[Symbol.iterator]();
  }
  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }
  toString(): string {
    return this.pairs.map(([name, value]) => `${encodeForm(name)}=${encodeForm(value)}`).join("&");
  }
}

/** Resolves `.` and `..` in a path that starts with `/`. */
function normalizePath(path: string): string {
  const out: string[] = [];
  const parts = path.split("/").slice(1);
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    const plain = part.replace(/%2e/gi, ".");
    if (plain === "..") {
      out.pop();
      if (last) out.push("");
    } else if (plain === ".") {
      if (last) out.push("");
    } else out.push(part);
  });
  return `/${out.join("/")}`;
}

/** `URL` for engines without it. */
export class BackgroundURL {
  protocol = "";
  username = "";
  password = "";
  hostname = "";
  port = "";
  private path = "/";
  private query = "";
  private fragment = "";
  readonly searchParams = new BackgroundURLSearchParams();

  constructor(url: string | { toString(): string }, base?: string | { toString(): string }) {
    const text = String(url)
      .trim()
      .replace(/[\t\n\r]/g, "");
    if (!this.parse(text, base === undefined ? undefined : new BackgroundURL(base))) {
      throw new TypeError(`Invalid URL: ${text}`);
    }
    this.searchParams._parse(this.query);
    this.searchParams._onChange = () => {
      const query = this.searchParams.toString();
      this.query = query === "" ? "" : `?${query}`;
    };
  }

  static canParse(url: string, base?: string): boolean {
    try {
      new BackgroundURL(url, base);
      return true;
    } catch {
      return false;
    }
  }

  private parse(text: string, base: BackgroundURL | undefined): boolean {
    const [, beforeHash, hash] = /^([^#]*)(#[\s\S]*)?$/.exec(text)!;
    const [, address, query] = /^([^?]*)(\?[\s\S]*)?$/.exec(beforeHash)!;
    const absolute = /^([a-z][a-z0-9+.-]*:)([\s\S]*)$/i.exec(address);
    let rest = address;
    if (absolute) {
      this.protocol = absolute[1].toLowerCase();
      if (!(this.protocol in DEFAULT_PORTS)) return false;
      rest = absolute[2].replace(/\\/g, "/").replace(/^\/*/, "//");
    } else {
      if (!base) return false;
      this.protocol = base.protocol;
      rest = rest.replace(/\\/g, "/");
    }

    if (rest.startsWith("//")) {
      const [, authority, path] = /^\/\/([^/]*)([\s\S]*)$/.exec(rest)!;
      const at = authority.lastIndexOf("@");
      if (at !== -1) {
        const [user, ...password] = authority.slice(0, at).split(":");
        this.username = encode(user, USERINFO);
        this.password = encode(password.join(":"), USERINFO);
      }
      if (!this.setHost(authority.slice(at + 1))) return false;
      this.path = normalizePath(encode(path || "/", PATH));
      this.query = encode(query ?? "", QUERY);
    } else {
      const from = base!;
      this.username = from.username;
      this.password = from.password;
      this.hostname = from.hostname;
      this.port = from.port;
      if (rest === "") {
        this.path = from.path;
        this.query = query === undefined ? from.query : encode(query, QUERY);
      } else {
        const full = rest.startsWith("/") ? rest : from.path.slice(0, from.path.lastIndexOf("/") + 1) + rest;
        this.path = normalizePath(encode(full, PATH));
        this.query = encode(query ?? "", QUERY);
      }
    }
    if (this.query === "?") this.query = "";
    this.fragment = hash === undefined || hash === "#" ? "" : `#${encode(hash.slice(1), HASH)}`;
    return true;
  }

  private setHost(host: string): boolean {
    const match = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::(\d*))?$/i.exec(host);
    if (!match) return false;
    let name = match[1].toLowerCase();
    if (!name.startsWith("[")) {
      try {
        name = decodeURIComponent(name).toLowerCase();
      } catch {
        return false;
      }
      if (!/^[a-z0-9._~!$&'()*+,;=-]+$/.test(name)) return false;
    }
    if (Number(match[2] ?? 0) > 65535) return false;
    const port = match[2] ? String(Number(match[2])) : "";
    this.hostname = name;
    this.port = port === DEFAULT_PORTS[this.protocol] ? "" : port;
    return true;
  }

  get host(): string {
    return this.port === "" ? this.hostname : `${this.hostname}:${this.port}`;
  }
  set host(value: string) {
    this.setHost(value);
  }
  get origin(): string {
    return `${this.protocol}//${this.host}`;
  }
  get pathname(): string {
    return this.path;
  }
  set pathname(value: string) {
    this.path = normalizePath(encode(value.startsWith("/") ? value : `/${value}`, PATH).replace(/\?/g, "%3F"));
  }
  get search(): string {
    return this.query;
  }
  set search(value: string) {
    const query = value.replace(/^\?/, "");
    this.query = query === "" ? "" : `?${encode(query, QUERY)}`;
    this.searchParams._parse(this.query);
  }
  get hash(): string {
    return this.fragment;
  }
  set hash(value: string) {
    const hash = value.replace(/^#/, "");
    this.fragment = hash === "" ? "" : `#${encode(hash, HASH)}`;
  }
  get href(): string {
    const password = this.password === "" ? "" : `:${this.password}`;
    const user = this.username === "" && password === "" ? "" : `${this.username}${password}@`;
    return `${this.protocol}//${user}${this.host}${this.path}${this.query}${this.fragment}`;
  }
  toString(): string {
    return this.href;
  }
  toJSON(): string {
    return this.href;
  }
}
