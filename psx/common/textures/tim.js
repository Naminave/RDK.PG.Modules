/**
 * Hardware-standard Sony PS1 texture decoders: TIM (4/8/16/24-bit) and TPAGE RAW (BGR555 + 4-bit CLUT VRAM).
 * Engine-specific sprite atlas formats live under engines/<engine>/.
 */
import { viewOf } from '../../../core/js/binary_cursor.js';

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x00FF]).buffer)[0] === 0xFF;

export function bgr555Write(out, di, w, transparentZero = true) {
  if (transparentZero && w === 0) {
    out[di + 3] = 0;
    return;
  }
  const r = w & 0x1F;
  const g = (w >> 5) & 0x1F;
  const b = (w >> 10) & 0x1F;
  out[di] = (r << 3) | (r >> 2);
  out[di + 1] = (g << 3) | (g >> 2);
  out[di + 2] = (b << 3) | (b >> 2);
  out[di + 3] = 255;
}

export function decodeTimToCanvas(bytes, { clutIndex = 0 } = {}) {
  if (!bytes || bytes.length < 20) return null;
  const dv = viewOf(bytes);
  if (dv.getUint32(0, true) !== 0x10) return null;
  const flags = dv.getUint32(4, true);
  const pmode = flags & 0x07;
  let cur = 8;
  let pal = null;
  let pal32 = null;
  let clutCount = 0;
  let safeClutIdx = 0;
  if (flags & 0x08) {
    if (cur + 12 > bytes.length) return null;
    const cnum = dv.getUint32(cur, true);
    if (cnum < 12 || cur + cnum > bytes.length) return null;
    const nCol = Math.floor((cnum - 12) / 2);
    const colorsPerClut = pmode === 0 ? 16 : 256;
    clutCount = Math.max(1, Math.floor(nCol / colorsPerClut));
    safeClutIdx = Math.max(0, Math.min(clutCount - 1, clutIndex | 0));
    const clutStart = safeClutIdx * colorsPerClut;
    const take = Math.min(colorsPerClut, Math.max(0, nCol - clutStart));
    pal = new Uint8ClampedArray(Math.max(256, take) * 4);
    for (let i = 0; i < take; i++) {
      bgr555Write(pal, i * 4, dv.getUint16(cur + 12 + (clutStart + i) * 2, true));
    }
    if (IS_LITTLE_ENDIAN) pal32 = new Uint32Array(pal.buffer);
    cur += cnum;
  }
  if (cur + 12 > bytes.length) return null;
  const pw = dv.getUint16(cur + 8, true);
  const ph = dv.getUint16(cur + 10, true);
  const pxl = bytes.subarray(cur + 12);
  let width = pw;
  let height = ph;
  if (pmode === 0) width = pw * 4;
  else if (pmode === 1) width = pw * 2;
  else if (pmode === 3) width = Math.floor((pw * 2) / 3);
  else if (pmode !== 2) return null;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(width, height);
  const d = img.data;
  const d32 = IS_LITTLE_ENDIAN ? new Uint32Array(d.buffer) : null;
  const nPx = width * height;
  if (pmode === 0) {
    const nBytes = Math.min(Math.floor(nPx / 2), pxl.length);
    if (d32 && pal32) {
      for (let i = 0; i < nBytes; i++) {
        const b = pxl[i];
        d32[i * 2] = pal32[b & 0x0F];
        d32[i * 2 + 1] = pal32[(b >> 4) & 0x0F];
      }
    } else if (d32) {
      for (let i = 0; i < nBytes; i++) {
        const b = pxl[i];
        const g0 = (b & 0x0F) * 17;
        const g1 = ((b >> 4) & 0x0F) * 17;
        d32[i * 2] = (0xFF000000 | (g0 << 16) | (g0 << 8) | g0) >>> 0;
        d32[i * 2 + 1] = (0xFF000000 | (g1 << 16) | (g1 << 8) | g1) >>> 0;
      }
    } else {
      for (let i = 0; i < nBytes; i++) {
        const b = pxl[i];
        const idx0 = b & 0x0F;
        const idx1 = (b >> 4) & 0x0F;
        const di0 = i * 8;
        const di1 = di0 + 4;
        if (pal) {
          d[di0] = pal[idx0 * 4]; d[di0 + 1] = pal[idx0 * 4 + 1]; d[di0 + 2] = pal[idx0 * 4 + 2]; d[di0 + 3] = pal[idx0 * 4 + 3];
          d[di1] = pal[idx1 * 4]; d[di1 + 1] = pal[idx1 * 4 + 1]; d[di1 + 2] = pal[idx1 * 4 + 2]; d[di1 + 3] = pal[idx1 * 4 + 3];
        } else {
          d[di0] = d[di0 + 1] = d[di0 + 2] = idx0 * 17; d[di0 + 3] = 255;
          d[di1] = d[di1 + 1] = d[di1 + 2] = idx1 * 17; d[di1 + 3] = 255;
        }
      }
    }
  } else if (pmode === 1) {
    const count = Math.min(nPx, pxl.length);
    if (d32 && pal32) {
      for (let i = 0; i < count; i++) d32[i] = pal32[pxl[i]];
    } else if (d32) {
      for (let i = 0; i < count; i++) {
        const v = pxl[i];
        d32[i] = (0xFF000000 | (v << 16) | (v << 8) | v) >>> 0;
      }
    } else {
      for (let i = 0; i < count; i++) {
        const idx = pxl[i];
        const di = i * 4;
        if (pal) {
          d[di] = pal[idx * 4]; d[di + 1] = pal[idx * 4 + 1]; d[di + 2] = pal[idx * 4 + 2]; d[di + 3] = pal[idx * 4 + 3];
        } else {
          d[di] = d[di + 1] = d[di + 2] = idx; d[di + 3] = 255;
        }
      }
    }
  } else if (pmode === 2) {
    const dvP = viewOf(pxl.subarray(0, Math.min(pxl.length, nPx * 2)));
    const count = Math.min(nPx, dvP.byteLength >>> 1);
    if (d32) {
      for (let i = 0; i < count; i++) {
        const w = dvP.getUint16(i * 2, true);
        if (w === 0) continue;
        const r = w & 0x1F;
        const g = (w >> 5) & 0x1F;
        const b = (w >> 10) & 0x1F;
        d32[i] = (0xFF000000 | (((b << 3) | (b >> 2)) << 16) | (((g << 3) | (g >> 2)) << 8) | ((r << 3) | (r >> 2))) >>> 0;
      }
    } else {
      for (let i = 0; i < count; i++) {
        bgr555Write(d, i * 4, dvP.getUint16(i * 2, true));
      }
    }
  } else {
    for (let i = 0; i < nPx && i * 3 + 2 < pxl.length; i++) {
      const di = i * 4;
      d[di] = pxl[i * 3];
      d[di + 1] = pxl[i * 3 + 1];
      d[di + 2] = pxl[i * 3 + 2];
      d[di + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const result = { canvas, width, height, pmode, clutCount, clutIndex: safeClutIdx };
  if (clutCount > 1) {
    result.renderClut = (nextIdx) => decodeTimToCanvas(bytes, { clutIndex: nextIdx });
  }
  return result;
}

export function decodeRawToCanvas(bytes, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(width, height);
  const d = img.data;
  const dv = viewOf(bytes);
  const count = Math.min(width * height, dv.byteLength >>> 1);
  if (IS_LITTLE_ENDIAN) {
    const d32 = new Uint32Array(d.buffer);
    for (let i = 0; i < count; i++) {
      const w = dv.getUint16(i * 2, true);
      const r = w & 0x1F;
      const g = (w >> 5) & 0x1F;
      const b = (w >> 10) & 0x1F;
      d32[i] = (0xFF000000 | (((b << 3) | (b >> 2)) << 16) | (((g << 3) | (g >> 2)) << 8) | ((r << 3) | (r >> 2))) >>> 0;
    }
  } else {
    for (let i = 0; i < count; i++) {
      bgr555Write(d, i * 4, dv.getUint16(i * 2, true), false);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export function decodeRaw4bitIndices(bytes) {
  if (!bytes) return new Uint8Array();
  const indices = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    indices[i * 2] = bytes[i] & 0x0F;
    indices[i * 2 + 1] = bytes[i] >> 4;
  }
  return indices;
}

export function decodeRawIndexedToCanvas(bytes, width = 256, height = 256) {
  const indices = decodeRaw4bitIndices(bytes);
  if (indices.length < width * height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const img = ctx.createImageData(width, height);
  const total = width * height;
  if (IS_LITTLE_ENDIAN) {
    const d32 = new Uint32Array(img.data.buffer);
    for (let i = 0; i < total; i++) {
      const s = indices[i] * 17;
      d32[i] = (0xFF000000 | (s << 16) | (s << 8) | s) >>> 0;
    }
  } else {
    for (let i = 0; i < total; i++) {
      const shade = indices[i] * 17;
      const di = i * 4;
      img.data[di] = img.data[di + 1] = img.data[di + 2] = shade;
      img.data[di + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export function decodeClutRgba(tpageU16Map, clutWord, transparentIndexZero = false, wrapYFallback = false) {
  const cx = (clutWord & 0x3F) << 4;
  const cy = (clutWord >> 6) & 0x1FF;
  const basePg = Math.floor(cx / 64);
  const pg = basePg + (cy >= 256 ? 16 : 0);
  const lx = cx % 64;
  const localY = cy % 256;
  let page = tpageU16Map.get(pg);
  if (!page && wrapYFallback && cy >= 256) {
    page = tpageU16Map.get(basePg);
  }
  if (!page || lx + 16 > 64) return null;
  const pal = new Uint8ClampedArray(16 * 4);
  for (let i = 0; i < 16; i++) bgr555Write(pal, i * 4, page[localY * 64 + lx + i]);
  if (transparentIndexZero) pal[3] = 0;
  return pal;
}
