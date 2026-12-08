/**
 * Client-minted group thread ids (`th_` + 26 base32 characters of 128 random bits), shared by the main process and
 * the renderer. The renderer mints one per New thread dialog so a retry after a lost answer names the same thread
 * and creating it stays idempotent.
 */

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** `th_` + the first 26 base32 characters of `bytes` (16 random bytes give exactly 26). */
export function encodeGroupThreadId(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return `th_${out.slice(0, 26).padEnd(26, 'a')}`;
}

/** A new group thread id from the platform's secure random source (Web Crypto: the renderer and Node alike). */
export function mintGroupThreadId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return encodeGroupThreadId(bytes);
}
