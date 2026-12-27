/**
 * Pure deterministic non-cryptographic hashing shared across `src/core/`.
 * Zero `node:` / `bun:` / `typescript` imports.
 */

/** Dual 32-bit FNV-1a hash formatted as a deterministic 16-hex-char string (`v1:<h1h2>`). */
export function dualFnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch ^ ((i & 0xff) + 0x55), 0x01000193) >>> 0;
  }
  return `v1:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
