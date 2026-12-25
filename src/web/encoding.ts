/** UTF-8 and Base64, for engines without `TextEncoder`, `TextDecoder`, `btoa` and `atob`. */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The UTF-8 bytes of text. Lone surrogates become U+FFFD, as in `TextEncoder`. */
export function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const character of text) {
    let code = character.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else {
      bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
  }
  return new Uint8Array(bytes);
}

/** Text from UTF-8 bytes. Invalid bytes become U+FFFD, and a leading byte order mark is dropped. */
export function decodeUtf8(bytes: Uint8Array): string {
  let text = "";
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (i < bytes.length) {
    const first = bytes[i++];
    if (first < 0x80) {
      text += String.fromCharCode(first);
      continue;
    }
    // The number of bytes that follow, and the lowest and highest value the next one may have.
    let more = 0;
    let low = 0x80;
    let high = 0xbf;
    if (first >= 0xc2 && first <= 0xdf) more = 1;
    else if (first >= 0xe0 && first <= 0xef) {
      more = 2;
      if (first === 0xe0) low = 0xa0;
      if (first === 0xed) high = 0x9f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      more = 3;
      if (first === 0xf0) low = 0x90;
      if (first === 0xf4) high = 0x8f;
    }
    let code = more === 0 ? 0xfffd : first & (0x3f >> more);
    for (; more > 0; more--) {
      const next = bytes[i];
      if (next === undefined || next < low || next > high) {
        code = 0xfffd;
        break;
      }
      code = (code << 6) | (next & 63);
      low = 0x80;
      high = 0xbf;
      i++;
    }
    text += String.fromCodePoint(code);
  }
  return text;
}

/** Bytes as Base64. */
export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    parts.push(
      ALPHABET[chunk >> 18] +
        ALPHABET[(chunk >> 12) & 63] +
        (i + 1 < bytes.length ? ALPHABET[(chunk >> 6) & 63] : "=") +
        (i + 2 < bytes.length ? ALPHABET[chunk & 63] : "="),
    );
  }
  return parts.join("");
}

const VALUES = new Map([...ALPHABET].map((character, value) => [character, value]));

/** Bytes from Base64. White space and padding are ignored. */
export function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/[\s=]+/g, "");
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let length = 0;
  for (const character of clean) {
    const value = VALUES.get(character);
    if (value === undefined) throw new Error("The text is not valid Base64.");
    buffer = ((buffer << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[length++] = (buffer >> bits) & 255;
    }
  }
  return bytes;
}

/** `TextEncoder` for engines without it. */
export class BackgroundTextEncoder {
  readonly encoding = "utf-8";
  encode(text = ""): Uint8Array {
    return encodeUtf8(String(text));
  }
}

/** `TextDecoder` for engines without it. It reads UTF-8 only. */
export class BackgroundTextDecoder {
  readonly encoding = "utf-8";
  constructor(label = "utf-8") {
    if (!/^utf-?8$/i.test(label)) throw new RangeError(`"${label}" is not supported in the background, only utf-8.`);
  }
  decode(input?: ArrayBuffer | ArrayBufferView): string {
    return input === undefined ? "" : decodeUtf8(viewBytes(input));
  }
}

/** The bytes of a buffer or a view on one. */
export function viewBytes(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  return ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
}
