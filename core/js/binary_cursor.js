/**
 * Platform-agnostic binary search & helper utilities for browser/Node ES modules.
 */

export function findBytes(hay, needle, fromIndex = 0) {
  if (!hay || !needle || needle.length === 0) return -1;
  const limit = hay.length - needle.length;
  outer: for (let i = fromIndex; i <= limit; i++) {
    if (hay[i] !== needle[0]) continue;
    for (let j = 1; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export function asciiTag(bytes, offset, length) {
  if (offset < 0 || offset + length > bytes.length) return '';
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

export function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function readCString(bytes, offset, maxLen = bytes.length - offset) {
  let end = offset;
  const lim = Math.min(bytes.length, offset + maxLen);
  while (end < lim && bytes[end] !== 0) end++;
  return new TextDecoder('ascii').decode(bytes.subarray(offset, end));
}

export function parseHexOrInt(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const n = /^0x/i.test(trimmed) ? parseInt(trimmed, 16) : parseInt(trimmed, 10);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}
