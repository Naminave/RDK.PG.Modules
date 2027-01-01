/**
 * 3DO 3HEX (.TEX) texture container decoder for RDK.PG (psx/engines/3do).
 * Verified against Army Men: Sarge's Heroes (USA) SARGE.EXE func_8004AE40.
 *
 * Layout:
 *   8 B header: "3HEX" + u32 count
 *   Per entry:
 *     16 B header: u32 width, height, bpp_mode (0=4bpp, 1=8bpp, 2=16bpp), tex_hash
 *     pixels: (width * height / 2) | (width * height) | (width * height * 2)
 *     If bpp_mode in {0, 1}: u32 clut_hash + CLUT (32 B for 4bpp, 512 B for 8bpp)
 *   Optional trailing 32 B * count table is ignored by func_8004AE40.
 */

export function ps1Rgb555ToRgba(word) {
  // PS1 15-bit RGB555: 0x0000 (transparent) and 0x8000 (STP bit only, RGB=0)
  // are both transparent cutout in 3DO 3HEX textures (e.g. MN_SQPT.TEX [1] foliage,
  // ARM01.TEX [0] padding). Verified 0 px_0x8000 refs in SARGE/L3_BDMB/ACT5B.
  if ((word & 0x7FFF) === 0) return [0, 0, 0, 0];
  const r = Math.floor(((word & 0x1F) * 255) / 31);
  const g = Math.floor((((word >> 5) & 0x1F) * 255) / 31);
  const b = Math.floor((((word >> 10) & 0x1F) * 255) / 31);
  return [r, g, b, 255];
}

export function decode3HexTextures(bytes) {
  if (!bytes || bytes.length < 8) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes[0] !== 0x33 || // '3'
    bytes[1] !== 0x48 || // 'H'
    bytes[2] !== 0x45 || // 'E'
    bytes[3] !== 0x58    // 'X'
  ) {
    return [];
  }
  const count = view.getUint32(4, true);
  let pos = 8;
  const out = [];

  for (let idx = 0; idx < count; idx++) {
    if (pos + 16 > bytes.length) break;
    const width = view.getUint32(pos, true);
    const height = view.getUint32(pos + 4, true);
    const bppMode = view.getUint32(pos + 8, true);
    const texHash = view.getUint32(pos + 12, true);
    pos += 16;

    if (!width || !height || width > 1024 || height > 1024) break;
    const rgba = new Uint8Array(width * height * 4);
    let clutHash = null;

    if (bppMode === 0) {
      const rowBytes = width >> 1;
      const pixSz = rowBytes * height;
      const pixOff = pos;
      pos += pixSz;
      if (pos + 36 > bytes.length) break;
      clutHash = view.getUint32(pos, true);
      pos += 4;
      const pal = new Array(16);
      for (let c = 0; c < 16; c++) pal[c] = ps1Rgb555ToRgba(view.getUint16(pos + c * 2, true));
      pos += 32;
      for (let y = 0; y < height; y++) {
        const ro = pixOff + y * rowBytes;
        for (let bx = 0; bx < rowBytes; bx++) {
          const byte = bytes[ro + bx];
          const o0 = (y * width + bx * 2) * 4;
          const p0 = pal[byte & 0x0F];
          const p1 = pal[(byte >> 4) & 0x0F];
          rgba[o0] = p0[0]; rgba[o0 + 1] = p0[1]; rgba[o0 + 2] = p0[2]; rgba[o0 + 3] = p0[3];
          rgba[o0 + 4] = p1[0]; rgba[o0 + 5] = p1[1]; rgba[o0 + 6] = p1[2]; rgba[o0 + 7] = p1[3];
        }
      }
    } else if (bppMode === 1) {
      const pixSz = width * height;
      const pixOff = pos;
      pos += pixSz;
      if (pos + 516 > bytes.length) break;
      clutHash = view.getUint32(pos, true);
      pos += 4;
      const pal = new Array(256);
      for (let c = 0; c < 256; c++) pal[c] = ps1Rgb555ToRgba(view.getUint16(pos + c * 2, true));
      pos += 512;
      for (let i = 0; i < pixSz; i++) {
        const p = pal[bytes[pixOff + i]];
        const o = i * 4;
        rgba[o] = p[0]; rgba[o + 1] = p[1]; rgba[o + 2] = p[2]; rgba[o + 3] = p[3];
      }
    } else if (bppMode === 2) {
      const pixCount = width * height;
      const pixSz = pixCount * 2;
      if (pos + pixSz > bytes.length) break;
      for (let i = 0; i < pixCount; i++) {
        const p = ps1Rgb555ToRgba(view.getUint16(pos + i * 2, true));
        const o = i * 4;
        rgba[o] = p[0]; rgba[o + 1] = p[1]; rgba[o + 2] = p[2]; rgba[o + 3] = p[3];
      }
      pos += pixSz;
    } else {
      break;
    }

    out.push({
      index: idx,
      width,
      height,
      bppMode,
      texHash: `0x${texHash.toString(16).toUpperCase().padStart(8, '0')}`,
      clutHash: clutHash === null ? null : `0x${clutHash.toString(16).toUpperCase().padStart(8, '0')}`,
      rgba,
    });
  }

  return out;
}
