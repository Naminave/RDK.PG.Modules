/**
 * Warthog PS1 BOT+INF 4/8-bit sprite atlas decoder (headless + DOM compatible).
 */
import { viewOf } from '../../../core/js/binary_cursor.js';
import { bgr555Write } from '../../common/textures/tim.js';

export function decodeBotInfAtlas(botBytes, infBytes, cfg) {
  const [baseX, baseY] = cfg.vram_origin;
  const [vramW, vramH] = cfg.vram_wh;
  const entryBytes = cfg.entry_bytes ?? 16;
  const dvB = viewOf(botBytes);
  const dvI = viewOf(infBytes);
  const nEnt = Math.floor(infBytes.length / entryBytes);
  const sprites = [];
  for (let i = 0; i < nEnt; i++) {
    const o = i * entryBytes;
    const vx = dvI.getUint16(o, true);
    const vy = dvI.getUint16(o + 2, true);
    const cx = dvI.getUint16(o + 4, true);
    const cy = dvI.getUint16(o + 6, true);
    const wWords = dvI.getUint16(o + 8, true);
    const h = dvI.getUint16(o + 10, true);
    const f0 = dvI.getUint16(o + 12, true);
    if (f0 === 2 || !wWords || !h || wWords > 128 || h > 256) continue;
    const is8 = f0 === 1;
    const nCol = is8 ? 256 : 16;
    const clx = cx - baseX;
    const cly = cy - baseY;
    const vx0 = vx - baseX;
    const vy0 = vy - baseY;
    if (clx < 0 || clx + nCol > vramW || cly < 0 || cly >= vramH || vx0 < 0 || vx0 + wWords > vramW || vy0 < 0 || vy0 + h > vramH) continue;
    const pal = new Uint8ClampedArray(nCol * 4);
    for (let k = 0; k < nCol; k++) bgr555Write(pal, k * 4, dvB.getUint16((cly * vramW + clx + k) * 2, true));
    const pxW = is8 ? 2 : 4;
    const width = wWords * pxW;
    const rgba = new Uint8ClampedArray(width * h * 4);
    for (let yy = 0; yy < h; yy++) {
      const row = (vy0 + yy) * vramW + vx0;
      for (let xw = 0; xw < wWords; xw++) {
        const word = dvB.getUint16((row + xw) * 2, true);
        if (is8) {
          for (let bi = 0; bi < 2; bi++) {
            const ci = ((word >> (bi * 8)) & 0xFF) * 4;
            const di = (yy * width + xw * 2 + bi) * 4;
            rgba[di] = pal[ci];
            rgba[di + 1] = pal[ci + 1];
            rgba[di + 2] = pal[ci + 2];
            rgba[di + 3] = pal[ci + 3];
          }
        } else {
          for (let nb = 0; nb < 4; nb++) {
            const ci = ((word >> (nb * 4)) & 0xF) * 4;
            const di = (yy * width + xw * 4 + nb) * 4;
            rgba[di] = pal[ci];
            rgba[di + 1] = pal[ci + 1];
            rgba[di + 2] = pal[ci + 2];
            rgba[di + 3] = pal[ci + 3];
          }
        }
      }
    }
    sprites.push({ id: i, rgba, w: width, h });
  }

  const atlasW = 768;
  let sx = 4;
  let sy = 4;
  let rh = 0;
  const frames = [];
  const placed = [];
  for (const s of sprites) {
    if (sx + s.w + 4 > atlasW) {
      sx = 4;
      sy += rh + 4;
      rh = 0;
    }
    placed.push([s, sx, sy]);
    frames.push({ id: s.id, x: sx, y: sy, w: s.w, h: s.h });
    sx += s.w + 4;
    rh = Math.max(rh, s.h);
  }
  const atlasH = Math.max(16, sy + rh + 4);
  const atlasRgba = new Uint8ClampedArray(atlasW * atlasH * 4);
  for (const [s, px, py] of placed) {
    const rowBytes = s.w * 4;
    for (let yy = 0; yy < s.h; yy++) {
      const srcOff = yy * rowBytes;
      const dstOff = ((py + yy) * atlasW + px) * 4;
      atlasRgba.set(s.rgba.subarray(srcOff, srcOff + rowBytes), dstOff);
    }
  }

  let atlasCanvas = null;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = atlasW;
    canvas.height = atlasH;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(atlasW, atlasH);
      img.data.set(atlasRgba);
      ctx.putImageData(img, 0, 0);
      atlasCanvas = canvas;
    }
  }

  return {
    canvas: atlasCanvas,
    rgba: atlasRgba,
    width: atlasW,
    height: atlasH,
    count: sprites.length,
    frames,
  };
}

export function buildSpriteSheetAnimation(atlasRes, animSpec = null) {
  if (!atlasRes || !Array.isArray(atlasRes.frames) || !atlasRes.frames.length) return null;
  const byId = new Map(atlasRes.frames.map((frame, index) => [frame.id ?? index, frame]));
  let selectedFrames = atlasRes.frames;
  if (Array.isArray(animSpec?.frames) && animSpec.frames.length) {
    selectedFrames = animSpec.frames
      .map((entry) => {
        const frameId = typeof entry === 'object' ? (entry.id ?? entry.frame) : entry;
        const base = byId.get(frameId) || atlasRes.frames[Number(frameId)];
        if (!base) return null;
        return typeof entry === 'object'
          ? {
              ...base,
              ...(Number.isFinite(entry.durationMs) && entry.durationMs > 0 ? { durationMs: Number(entry.durationMs) } : {}),
              ...(Number.isFinite(entry.offsetX) ? { offsetX: Number(entry.offsetX) } : {}),
              ...(Number.isFinite(entry.offsetY) ? { offsetY: Number(entry.offsetY) } : {}),
            }
          : base;
      })
      .filter(Boolean);
  }
  if (!selectedFrames.length) return null;
  const fps = Number.isFinite(animSpec?.fps) && animSpec.fps > 0 ? Number(animSpec.fps) : 8;
  return {
    id: String(animSpec?.id || atlasRes.id || 'sprite-atlas'),
    atlasCanvas: atlasRes.canvas || null,
    width: atlasRes.width,
    height: atlasRes.height,
    fps,
    loop: animSpec?.loop !== false,
    frames: selectedFrames.map((frame) => ({
      id: frame.id,
      x: frame.x,
      y: frame.y,
      w: frame.w,
      h: frame.h,
      offsetX: frame.offsetX || 0,
      offsetY: frame.offsetY || 0,
      ...(Number.isFinite(frame.durationMs) && frame.durationMs > 0 ? { durationMs: frame.durationMs } : {}),
    })),
  };
}
