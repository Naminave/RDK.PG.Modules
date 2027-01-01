/**
 * Pure zero-DOM parser for Warthog PS1 .XAD XA-audio metadata tables.
 * Verified on retail discs: fixed 64-byte payload (32 x uint16 LE).
 * - First 13 words (0..12): monotonic track/index table.
 * - Remaining 19 words (13..31): track sector/duration hints & flags (observed
 *   entries match scanned XA sector spans + 2 sectors).
 */
import { viewOf } from '../../../core/js/binary_cursor.js';

export const XAD_BYTE_LENGTH = 64;
export const XAD_INDEX_WORD_COUNT = 13;

export function parseXadTable(bytes, opts = {}) {
  if (!bytes || bytes.length < 2) return null;
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const expectedLength = opts.byteLength ?? XAD_BYTE_LENGTH;
  const wordCount = Math.floor(u8.length / 2);
  const dv = viewOf(u8);
  const entries = new Array(wordCount);
  let nonZeroCount = 0;
  for (let i = 0; i < wordCount; i++) {
    const val = dv.getUint16(i * 2, true);
    entries[i] = val;
    if (val !== 0) nonZeroCount++;
  }
  const indexCount = Math.min(XAD_INDEX_WORD_COUNT, wordCount);
  const indexTable = entries.slice(0, indexCount);
  const sectorHints = entries.slice(indexCount);
  let monotonicIndex = true;
  for (let i = 1; i < indexTable.length; i++) {
    if (indexTable[i] < indexTable[i - 1]) {
      monotonicIndex = false;
      break;
    }
  }
  return {
    byteLength: u8.length,
    expectedLength,
    exactSizeMatch: u8.length === expectedLength,
    wordCount,
    nonZeroCount,
    monotonicIndex,
    indexTable,
    sectorHints,
    entries,
  };
}
