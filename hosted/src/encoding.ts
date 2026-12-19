// Byte helpers shared by the SSH signature, the App JWT and the webhook check. Web APIs only.

export const utf8 = new TextEncoder();

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function base64url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// Standard base64 (RFC 4648 section 4) read strictly: the standard alphabet only, no whitespace,
// padding to a multiple of four characters and only at the end, and no bits set past the last byte,
// so each byte string has exactly one accepted form. Returns the decoded length, or null for any
// other text; nothing is allocated.
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_VALUE = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i++) BASE64_VALUE[BASE64_ALPHABET.charCodeAt(i)] = i;
const base64Value = (text: string, i: number): number => {
  const code = text.charCodeAt(i);
  return code < 128 ? (BASE64_VALUE[code] as number) : -1;
};

export function strictBase64Length(text: string): number | null {
  if (text.length % 4 !== 0) return null;
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const data = text.length - pad;
  for (let i = 0; i < data; i++) if (base64Value(text, i) < 0) return null;
  // The last character before the padding carries 2 (one `=`) or 4 (two) bits past the end.
  if (pad === 1 && (base64Value(text, data - 1) & 0x03) !== 0) return null;
  if (pad === 2 && (base64Value(text, data - 1) & 0x0f) !== 0) return null;
  return (text.length / 4) * 3 - pad;
}

// Decodes text strictBase64Length accepted.
export function fromStrictBase64(text: string): Uint8Array {
  const length = strictBase64Length(text);
  if (length === null) throw new Error('not strict base64');
  const out = new Uint8Array(length);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const n =
      (base64Value(text, i) << 18) |
      (base64Value(text, i + 1) << 12) |
      (Math.max(0, base64Value(text, i + 2)) << 6) |
      Math.max(0, base64Value(text, i + 3));
    if (o < length) out[o++] = (n >> 16) & 0xff;
    if (o < length) out[o++] = (n >> 8) & 0xff;
    if (o < length) out[o++] = n & 0xff;
  }
  return out;
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// The body of a PEM block with the given label, or null.
export function pemBody(text: string, label: string): Uint8Array | null {
  const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`).exec(text);
  return match === null ? null : fromBase64(match[1] as string);
}

// WebCrypto wants a BufferSource backed by an ArrayBuffer.
export function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}
