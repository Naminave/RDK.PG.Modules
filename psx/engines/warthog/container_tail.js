/**
 * Pure zero-DOM parser for the trailing VRAM + sprite atlas + index + level
 * payload appended after the Concat chunk table in Warthog packed containers.
 *
 * Verified layout (0-byte diff vs standalone files):
 * - [0x00000..0x40000) 262,144 B: 8 x 32,768 B raw VRAM TPAGE blocks
 * - [0x40000..0x80000) 262,144 B: sprite atlas (512x256)
 * - [0x80000..0x81000)   4,096 B: sprite index table
 * - [0x81000..end)               trailing level .WEC stream
 */
import { parseWecLevel } from './warthog_3d.js';

export const CONTAINER_VRAM_PAGE_BYTES = 32768;
export const CONTAINER_VRAM_PAGE_COUNT = 8;
export const CONTAINER_VRAM_BYTES = CONTAINER_VRAM_PAGE_BYTES * CONTAINER_VRAM_PAGE_COUNT; // 262,144
export const CONTAINER_ATLAS_BYTES = 262144;
export const CONTAINER_INDEX_BYTES = 4096;
export const CONTAINER_TAIL_FIXED_BYTES = CONTAINER_VRAM_BYTES + CONTAINER_ATLAS_BYTES + CONTAINER_INDEX_BYTES; // 528,384

export function parseContainerTail(tailBytes, opts = {}) {
  if (!tailBytes || !tailBytes.length) return null;
  const u8 = tailBytes instanceof Uint8Array ? tailBytes : new Uint8Array(tailBytes);
  const vramPageCount = opts.vramPageCount ?? CONTAINER_VRAM_PAGE_COUNT;
  const vramPageBytes = opts.vramPageBytes ?? CONTAINER_VRAM_PAGE_BYTES;
  const vramBytes = vramPageCount * vramPageBytes;
  const atlasBytes = opts.atlasBytes ?? CONTAINER_ATLAS_BYTES;
  const indexBytes = opts.indexBytes ?? CONTAINER_INDEX_BYTES;
  const fixedBytes = vramBytes + atlasBytes + indexBytes;

  if (u8.length < fixedBytes) {
    return {
      ok: false,
      reason: 'tail_shorter_than_fixed_vram_block',
      byteLength: u8.length,
      expectedMinBytes: fixedBytes,
      rawTail: u8,
    };
  }

  const vramPages = [];
  for (let i = 0; i < vramPageCount; i++) {
    const start = i * vramPageBytes;
    vramPages.push({
      index: i,
      offset: start,
      size: vramPageBytes,
      data: u8.subarray(start, start + vramPageBytes),
    });
  }

  const atlasOffset = vramBytes;
  const indexOffset = atlasOffset + atlasBytes;
  const levelsOffset = indexOffset + indexBytes;

  const spriteAtlas = u8.subarray(atlasOffset, indexOffset);
  const spriteIndex = u8.subarray(indexOffset, levelsOffset);
  const levelsRaw = u8.subarray(levelsOffset);

  let firstLevel = null;
  if (opts.parseFirstLevel && levelsRaw.length >= 24) {
    try {
      firstLevel = parseWecLevel(
        levelsRaw,
        opts.levelName || 'EMBEDDED_LEVEL',
        false,
        opts.levelsCfg || {},
        opts.handedness || [1, -1, -1],
      );
    } catch {
      firstLevel = null;
    }
  }

  return {
    ok: true,
    byteLength: u8.length,
    vramPages,
    spriteAtlas,
    spriteIndex,
    levelsOffset,
    levelsBytes: levelsRaw.length,
    levelsRaw,
    firstLevel,
  };
}
