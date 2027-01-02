/**
 * Experimental KID PS1 parser module for RDK.PG (`psx/engines/kid/`).
 * Reuses hardware-standard PS1 decoders from `psx/common/` (ISO9660 Mode2, TIM, STR, XA)
 * and parses KID's `CDDATA` 16-byte TOC containers:
 *   `<II4sHH>` repeated `count` times at offset 0: `(offset, size, tag_ascii4, idx_1based, count)`
 *   with `first.offset == count * 16`, holding `TIM`, `SEQ`, `TOD`, `VH`, `VB`, `TMD`, `PIC`.
 *
 * Scope: experimental asset inspection base (TIM images, STR FMVs, CDDATA TOC inventory).
 * `TMD` 3D mesh rendering, `TOD` animation, `SEQ`/`VH`/`VB` audio playback, and `CDEXEC`
 * overlays remain pending.
 */
import { Mode2DiscReader } from '../../common/disc/iso9660_mode2.js';
import { decodeTimToCanvas } from '../../common/textures/tim.js';
import {
  createStrProber,
  readStrFrameBitstream,
  decodeStrFirstFrameToRgba,
  decodeStrFrameToRgba,
  decodeStrAudioToWavBlob,
  readStrAudioChunkRaw,
} from '../../common/video/psx_str.js';
import {
  createCachedXaScanner,
  decodeXaTrackToWavBlob as decodeXaWav,
  decodeSpuAdpcm,
  pcmToWavBlob,
} from '../../common/audio/spu_xa.js';
import { parsePqesHeader, convertPqesToMidi } from '../../common/audio/midi.js';

function normalizePath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/^\\+/, '').toUpperCase();
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

function rgbaToCanvas(rgba, width, height) {
  if (typeof document === 'undefined' || !rgba || !width || !height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const img = ctx.createImageData(width, height);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * Parse a KID `CDDATA` 16-byte TOC header (`<II4sHH>`) at offset 0.
 * Returns null if the bytes do not match a valid TOC-16 table.
 */
export function parseCddataToc(bytes, totalSize = bytes?.byteLength || 0) {
  if (!bytes || bytes.byteLength < 16) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off0 = dv.getUint32(0, true);
  const sz0 = dv.getUint32(4, true);
  const idx0 = dv.getUint16(12, true);
  const cnt = dv.getUint16(14, true);
  if (idx0 !== 1 || cnt < 1 || cnt > 2048 || off0 !== cnt * 16 || off0 + sz0 > totalSize) return null;
  if (cnt * 16 > bytes.byteLength) return null;
  const entries = [];
  for (let k = 0; k < cnt; k++) {
    const base = k * 16;
    const offset = dv.getUint32(base, true);
    const size = dv.getUint32(base + 4, true);
    const idx = dv.getUint16(base + 12, true);
    const count = dv.getUint16(base + 14, true);
    let tag = '';
    for (let j = 0; j < 4; j++) {
      const ch = bytes[base + 8 + j];
      if (ch === 0) break;
      if (ch < 32 || ch > 126) return null;
      tag += String.fromCharCode(ch);
    }
    if (tag.length < 2 || idx !== k + 1 || count !== cnt || offset < cnt * 16 || offset + size > totalSize) {
      return null;
    }
    entries.push({ index: idx, tag, offset, size });
  }
  return entries;
}

/**
 * Parse a standard Sony PS1 VAB header (`pBAV`, version 7) and extract exact VAG byte offsets/sizes.
 */
export function parseVabHeader(vhBytes) {
  if (!vhBytes || vhBytes.byteLength < 32) return null;
  const dv = new DataView(vhBytes.buffer, vhBytes.byteOffset, vhBytes.byteLength);
  if (vhBytes[0] !== 0x70 || vhBytes[1] !== 0x42 || vhBytes[2] !== 0x41 || vhBytes[3] !== 0x56) return null;
  const version = dv.getUint32(4, true);
  const vabId = dv.getUint32(8, true);
  const progs = dv.getUint16(18, true);
  const tones = dv.getUint16(20, true);
  const vags = dv.getUint16(22, true);
  const tableOff = 32 + 128 * 16 + progs * 16 * 32;
  if (tableOff + 512 > vhBytes.byteLength) return null;
  const samples = [];
  let cursor = 0;
  for (let i = 1; i <= vags && i < 256; i++) {
    const size = dv.getUint16(tableOff + i * 2, true) * 8;
    if (size > 0) {
      samples.push({ index: i, offset: cursor, size });
      cursor += size;
    }
  }
  return { magic: 'pBAV', version, vabId, progs, tones, vags, totalVbBytes: cursor, samples };
}

/**
 * Parse a standard Sony PS1 `TMD` header (`id == 0x41`).
 */
export function parseTmdInfo(tmdBytes) {
  if (!tmdBytes || tmdBytes.byteLength < 12) return null;
  const dv = new DataView(tmdBytes.buffer, tmdBytes.byteOffset, tmdBytes.byteLength);
  const id = dv.getUint32(0, true);
  if (id !== 0x41) return null;
  const flags = dv.getUint32(4, true);
  const nObj = dv.getUint32(8, true);
  const objects = [];
  for (let i = 0; i < nObj && 12 + (i + 1) * 28 <= tmdBytes.byteLength; i++) {
    const base = 12 + i * 28;
    objects.push({
      index: i,
      vertOffset: dv.getUint32(base, true),
      vertCount: dv.getUint32(base + 4, true),
      normOffset: dv.getUint32(base + 8, true),
      normCount: dv.getUint32(base + 12, true),
      primOffset: dv.getUint32(base + 16, true),
      primCount: dv.getUint32(base + 20, true),
      scale: dv.getInt32(base + 24, true),
    });
  }
  return { id, flags, nObj, objects };
}

/**
 * Decode a standard Sony PS1 `TMD` (`id == 0x41`) into PlayGround S3D buckets + OBJ-ready geometry.
 * Handles the common untextured/textured Gouraud & flat tri/quad modes used by Pepsiman
 * (`0x25`, `0x2d`, `0x34`, `0x35`, `0x3c`, `0x3d`).
 */
export function parseTmdToS3D(tmdBytes, name = 'tmd_model') {
  const info = parseTmdInfo(tmdBytes);
  if (!info) return null;
  const dv = new DataView(tmdBytes.buffer, tmdBytes.byteOffset, tmdBytes.byteLength);
  const bucketMap = new Map();
  const getBucket = (tpage = -1, clut = 0) => {
    const key = `${tpage}:${clut}`;
    if (!bucketMap.has(key)) {
      bucketMap.set(key, { pg: -1, tpage, clut, semi: false, pos: [], uv: [], color: [] });
    }
    return bucketMap.get(key);
  };
  let ft3 = 0;
  let ft4 = 0;
  let gt3 = 0;
  let gt4 = 0;
  let totalVerts = 0;

  const pushVert = (bucket, vBase, vi, u, v, cr, cg, cb) => {
    const off = vBase + vi * 8;
    if (off + 6 > tmdBytes.byteLength) return;
    const x = dv.getInt16(off, true);
    const y = dv.getInt16(off + 2, true);
    const z = dv.getInt16(off + 4, true);
    bucket.pos.push(x, -y, -z);
    bucket.uv.push(u / 256, v / 256);
    bucket.color.push(cr, cg, cb);
  };

  for (const obj of info.objects) {
    const vBase = 12 + obj.vertOffset;
    totalVerts += obj.vertCount;
    let p = 12 + obj.primOffset;
    for (let pi = 0; pi < obj.primCount && p + 4 <= tmdBytes.byteLength; pi++) {
      const ilen = tmdBytes[p + 1];
      const flag = tmdBytes[p + 2];
      const mode = tmdBytes[p + 3];
      const body = p + 4;
      const isQuad = (mode & 0x08) !== 0;
      const isTex = (mode & 0x04) !== 0;
      const isGouraud = (mode & 0x10) !== 0;
      const isUnlit = (flag & 0x01) !== 0;
      const nextP = body + ilen * 4;
      if (nextP > tmdBytes.byteLength) break;

      if (isTex && !isGouraud) {
        // FT3/FT4: u0,v0,clut(u16) @+0, u1,v1,tpage(u16) @+4, u2,v2,pad @+8, [u3,v3,pad @+12]
        const clut = dv.getUint16(body + 2, true);
        const tpage = dv.getUint16(body + 6, true);
        const bucket = getBucket(tpage, clut);
        const uvPairs = isQuad
          ? [[tmdBytes[body], tmdBytes[body + 1]], [tmdBytes[body + 4], tmdBytes[body + 5]], [tmdBytes[body + 8], tmdBytes[body + 9]], [tmdBytes[body + 12], tmdBytes[body + 13]]]
          : [[tmdBytes[body], tmdBytes[body + 1]], [tmdBytes[body + 4], tmdBytes[body + 5]], [tmdBytes[body + 8], tmdBytes[body + 9]]];
        const uvBytes = isQuad ? 16 : 12;
        let cr = 0.78, cg = 0.78, cb = 0.78;
        let vStart = body + uvBytes;
        if (isUnlit) {
          cr = tmdBytes[vStart] / 255;
          cg = tmdBytes[vStart + 1] / 255;
          cb = tmdBytes[vStart + 2] / 255;
          vStart += 4;
        }
        const step = isUnlit ? 2 : 4;
        const vOff = isUnlit ? vStart : vStart + 2;
        if (vOff + (isQuad ? 3 : 2) * step + 2 <= nextP) {
          const idxs = isQuad
            ? [dv.getUint16(vOff, true), dv.getUint16(vOff + step, true), dv.getUint16(vOff + step * 2, true), dv.getUint16(vOff + step * 3, true)]
            : [dv.getUint16(vOff, true), dv.getUint16(vOff + step, true), dv.getUint16(vOff + step * 2, true)];
          const tris = isQuad ? [[0, 1, 2], [1, 3, 2]] : [[0, 1, 2]];
          for (const [a, b, c] of tris) {
            pushVert(bucket, vBase, idxs[a], uvPairs[a][0], uvPairs[a][1], cr, cg, cb);
            pushVert(bucket, vBase, idxs[b], uvPairs[b][0], uvPairs[b][1], cr, cg, cb);
            pushVert(bucket, vBase, idxs[c], uvPairs[c][0], uvPairs[c][1], cr, cg, cb);
          }
          if (isQuad) ft4 += 1; else ft3 += 1;
        }
      } else if (isTex && isGouraud) {
        // GT3/GT4: u0..uN, [rgb0..rgbN if unlit], indices
        const clut = dv.getUint16(body + 2, true);
        const tpage = dv.getUint16(body + 6, true);
        const bucket = getBucket(tpage, clut);
        const nC = isQuad ? 4 : 3;
        const uvPairs = [];
        for (let k = 0; k < nC; k++) uvPairs.push([tmdBytes[body + k * 4], tmdBytes[body + k * 4 + 1]]);
        const cBase = body + nC * 4;
        const cols = [];
        for (let k = 0; k < nC; k++) {
          if (isUnlit && cBase + k * 4 + 3 <= nextP) {
            cols.push([tmdBytes[cBase + k * 4] / 255, tmdBytes[cBase + k * 4 + 1] / 255, tmdBytes[cBase + k * 4 + 2] / 255]);
          } else {
            cols.push([0.78, 0.78, 0.78]);
          }
        }
        const vStart = isUnlit ? (cBase + nC * 4) : cBase;
        const step = isUnlit ? 2 : 4;
        const vOff = isUnlit ? vStart : vStart + 2;
        if (vOff + (nC - 1) * step + 2 <= nextP) {
          const idxs = [];
          for (let k = 0; k < nC; k++) idxs.push(dv.getUint16(vOff + k * step, true));
          const tris = isQuad ? [[0, 1, 2], [1, 3, 2]] : [[0, 1, 2]];
          for (const [a, b, c] of tris) {
            pushVert(bucket, vBase, idxs[a], uvPairs[a][0], uvPairs[a][1], cols[a][0], cols[a][1], cols[a][2]);
            pushVert(bucket, vBase, idxs[b], uvPairs[b][0], uvPairs[b][1], cols[b][0], cols[b][1], cols[b][2]);
            pushVert(bucket, vBase, idxs[c], uvPairs[c][0], uvPairs[c][1], cols[c][0], cols[c][1], cols[c][2]);
          }
          if (isQuad) gt4 += 1; else gt3 += 1;
        }
      } else if (mode === 0x34 || mode === 0x3c) {
        // G3/G4 untextured Gouraud
        const bucket = getBucket(-1, 0);
        const cr = tmdBytes[body] / 255;
        const cg = tmdBytes[body + 1] / 255;
        const cb = tmdBytes[body + 2] / 255;
        const vStart = body + 4;
        if (isQuad && vStart + 16 <= nextP) {
          const idxs = [dv.getUint16(vStart + 2, true), dv.getUint16(vStart + 6, true), dv.getUint16(vStart + 10, true), dv.getUint16(vStart + 14, true)];
          for (const [a, b, c] of [[0, 1, 2], [1, 3, 2]]) {
            pushVert(bucket, vBase, idxs[a], 0, 0, cr, cg, cb);
            pushVert(bucket, vBase, idxs[b], 0, 0, cr, cg, cb);
            pushVert(bucket, vBase, idxs[c], 0, 0, cr, cg, cb);
          }
          ft4 += 1;
        } else if (!isQuad && vStart + 12 <= nextP) {
          const idxs = [dv.getUint16(vStart + 2, true), dv.getUint16(vStart + 6, true), dv.getUint16(vStart + 10, true)];
          for (const ci of idxs) pushVert(bucket, vBase, ci, 0, 0, cr, cg, cb);
          ft3 += 1;
        }
      }
      p = nextP;
    }
  }

  return {
    name,
    vCnt: totalVerts,
    ft3,
    ft4,
    gt3,
    gt4,
    buckets: [...bucketMap.values()],
  };
}

export const psxKidBaseParser = {
  id: 'psx-kid',
  version: '2.0.4',
  api_version: 1,
  platform: 'psx',
  engine: 'kid-psx',
  experimental: true,

  canMount(file, config) {
    return Boolean(file && file.size >= 2352 * 32 && config && config.platform === 'psx' && config.parser_id === 'psx-kid');
  },

  async mount(file, config = {}) {
    const disc = new Mode2DiscReader(file, config.disc || {});
    await disc.mountIso({ recursive: true });

    const entries = [...disc.isoFiles.entries()].map(([name, info]) => ({
      path: name,
      name,
      absLba: info.lba,
      size: info.size,
      form2: name.endsWith('.STR') || name.endsWith('.XA'),
    }));
    const byPath = new Map(entries.map((e) => [normalizePath(e.path), e]));
    const matchedRegion = Object.entries(config.regions || {}).find(
      ([, r]) => (r.exe || '').toUpperCase() === (disc.exeName || '').toUpperCase(),
    );
    disc.region = matchedRegion ? matchedRegion[0] : 'JP';

    let disposed = false;
    const assertActive = () => {
      if (disposed) throw new Error(`[${psxKidBaseParser.id}] Session has been disposed.`);
    };
    const readEntry = async (entry) => {
      assertActive();
      return disc.readUserData(entry.absLba, entry.size);
    };
    const readResource = async (relPath) => {
      assertActive();
      const rec = byPath.get(normalizePath(relPath));
      return rec ? readEntry(rec) : null;
    };

    const videoCfg = () => ({
      form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
      video_fps: config.ui_and_video?.video_fps ?? 15,
    });
    const strProber = createStrProber(disc, videoCfg());
    const xaScanner = createCachedXaScanner(disc);

    const strEntries = entries.filter((e) => e.path.toUpperCase().endsWith('.STR'));
    const cddataPrefix = String(config.formats?.cddata_toc?.dir || 'CDDATA/').toUpperCase();
    const cddataEntries = entries.filter((e) => e.path.toUpperCase().startsWith(cddataPrefix));
    const tmdCache = new Map();
    const cddataTocCache = new Map();
    const timCanvasCache = new Map();
    const tmdEntries = [];
    const timPreviewEntries = [];
    const vabContainerEntries = [];

    const scannedCddata = await mapLimit(cddataEntries, 8, async (rec) => {
      if (rec.size < 32 || rec.size > 4 * 1024 * 1024) return null;
      try {
        const head = await disc.readUserData(rec.absLba, Math.min(rec.size, 4096));
        const toc = parseCddataToc(head, rec.size);
        return toc ? { rec, toc } : null;
      } catch {
        return null;
      }
    });

    for (const item of scannedCddata) {
      if (!item) continue;
      const { rec, toc } = item;
      cddataTocCache.set(rec.path, toc);
      let hasVh = false;
      let hasVb = false;
      for (const sub of toc) {
        const tag = sub.tag.trim().toUpperCase();
        if (tag === 'TMD' && rec.size <= 1024 * 1024) {
          tmdEntries.push({
            name: `${rec.path}#${sub.index}`,
            path: rec.path,
            index: sub.index,
            offset: sub.offset,
            size: sub.size,
            absLba: rec.absLba,
          });
        } else if (tag === 'TIM') {
          timPreviewEntries.push({
            name: `${rec.path}#${sub.index}`,
            path: rec.path,
            index: sub.index,
            offset: sub.offset,
            size: sub.size,
            absLba: rec.absLba,
            rec,
          });
        } else if (tag === 'VH') {
          hasVh = true;
        } else if (tag === 'VB') {
          hasVb = true;
        }
      }
      if (hasVh && hasVb && rec.size <= 2 * 1024 * 1024) {
        vabContainerEntries.push({ rec, toc });
      }
    }

    const readSubSlice = async (rec, offset, size) => {
      const startSec = rec.absLba + Math.floor(offset / 2048);
      const inSec = offset % 2048;
      const buf = await disc.readUserData(startSec, inSec + size);
      return buf.subarray(inSec, inSec + size);
    };

    const getS3D = async (entryOrName) => {
      assertActive();
      const name = typeof entryOrName === 'string' ? entryOrName : entryOrName?.name;
      if (!name) return null;
      if (tmdCache.has(name)) return tmdCache.get(name);
      const ref = tmdEntries.find((e) => e.name === name);
      if (!ref) return null;
      const rec = byPath.get(normalizePath(ref.path));
      if (!rec) return null;
      const slice = await readSubSlice(rec, ref.offset, ref.size);
      const s3d = parseTmdToS3D(slice, ref.name);
      if (s3d) tmdCache.set(name, s3d);
      return s3d;
    };

    const probeVideo = async (video) => {
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizePath(key));
      if (!rec) return null;
      return strProber.probe(rec, { full: true, cfg: videoCfg() });
    };

    const listVideos = async () => {
      assertActive();
      const probed = await mapLimit(strEntries, 6, (rec) => strProber.probe(rec, { full: false, cfg: videoCfg() }));
      return probed.filter(Boolean);
    };

    const decodeCddataTim = async (entry) => {
      if (timCanvasCache.has(entry.name)) return timCanvasCache.get(entry.name);
      try {
        const slice = await readSubSlice(entry.rec, entry.offset, entry.size);
        const decoded = decodeTimToCanvas(slice);
        if (!decoded?.canvas) {
          timCanvasCache.set(entry.name, null);
          return null;
        }
        const item = {
          name: entry.name,
          path: entry.path,
          kind: 'TIM',
          category: 'tim_toc',
          meta: `${decoded.width}×${decoded.height} · TOC #${entry.index}`,
          width: decoded.width,
          height: decoded.height,
          clutCount: decoded.clutCount || 1,
          clutIndex: decoded.clutIndex || 0,
          renderClut: decoded.renderClut || null,
          canvas: decoded.canvas,
        };
        timCanvasCache.set(entry.name, item);
        return item;
      } catch {
        timCanvasCache.set(entry.name, null);
        return null;
      }
    };

    const loadImages = async () => {
      assertActive();
      const maxImages = Number(config.formats?.cddata_toc?.max_preview_images ?? 48);
      const maxPerContainer = Number(config.formats?.cddata_toc?.max_preview_per_container ?? 8);
      const perContainerCounts = new Map();
      const selected = [];
      for (const entry of timPreviewEntries) {
        if (selected.length >= maxImages) break;
        const c = perContainerCounts.get(entry.path) || 0;
        if (c >= maxPerContainer) continue;
        perContainerCounts.set(entry.path, c + 1);
        selected.push(entry);
      }
      const decoded = await mapLimit(selected, 6, (e) => decodeCddataTim(e));
      return decoded.filter(Boolean);
    };

    const decodeVideoFirstFrame = async (video) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      const rec = key ? byPath.get(normalizePath(key)) : null;
      if (!rec) return null;
      const decoded = await decodeStrFirstFrameToRgba(disc, rec, videoCfg());
      if (!decoded) return null;
      const meta = await strProber.probe(rec, { full: false, cfg: videoCfg() });
      return {
        ...decoded,
        totalFrames: meta?.frameCount || 1,
        fps: meta?.fps || 15,
        canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height),
      };
    };

    const decodeVideoFrame = async (video, frameIndex = 0) => {
      assertActive();
      const probed = await probeVideo(video);
      if (!probed) return null;
      const decoded = await decodeStrFrameToRgba(disc, probed, frameIndex, videoCfg());
      if (!decoded) return null;
      return { ...decoded, canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height) };
    };

    const listUnifiedAssets = async () => {
      assertActive();
      const assets = [];
      for (const t of tmdEntries) {
        assets.push({
          id: `s3d:${t.name}`,
          kind: 'model3d',
          format: 'TMD',
          source: t.path,
          name: t.name,
          meta: `TMD mesh (${Math.round(t.size / 1024)} KB)`,
          badge: '.TMD',
          role: 'play',
          ref: t.name,
        });
      }
      const maxImages = Number(config.formats?.cddata_toc?.max_preview_images ?? 48);
      const maxPerContainer = Number(config.formats?.cddata_toc?.max_preview_per_container ?? 8);
      const perContainerCounts = new Map();
      let imgTotal = 0;
      for (const entry of timPreviewEntries) {
        if (imgTotal >= maxImages) break;
        const c = perContainerCounts.get(entry.path) || 0;
        if (c >= maxPerContainer) continue;
        perContainerCounts.set(entry.path, c + 1);
        imgTotal += 1;
        assets.push({
          id: `img:${entry.name}:tim`,
          kind: 'image',
          format: 'TIM',
          source: entry.path,
          name: entry.name,
          meta: `TOC #${entry.index} (${entry.size} B)`,
          badge: 'TIM',
          role: 'play',
          ref: { name: entry.name, path: entry.path },
          getThumbnail: async () => await decodeCddataTim(entry),
        });
      }
      for (const { rec, toc } of vabContainerEntries) {
        const vbSub = toc.find((e) => e.tag.trim().toUpperCase() === 'VB');
        assets.push({
          id: `sfx:${rec.path}`,
          kind: 'audio',
          format: 'VAB',
          source: rec.path,
          name: rec.path,
          meta: vbSub ? `VAB bank (${Math.round(vbSub.size / 1024)} KB)` : 'VAB audio bank',
          badge: 'VAB',
          role: 'play',
          ref: { name: rec.path, path: rec.path, size: rec.size },
        });
      }
      for (const rec of strEntries) {
        assets.push({
          id: `str:${rec.path}`,
          kind: 'video',
          format: 'STR',
          source: 'FMV',
          name: rec.path,
          meta: `STR stream (${Math.round(rec.size / 1024)} KB)`,
          badge: '.STR',
          role: 'play',
          ref: { path: rec.path, name: rec.name, size: rec.size },
          getThumbnail: async () => (await decodeVideoFirstFrame(rec))?.canvas || null,
        });
      }
      return assets;
    };

    return {
      parserId: psxKidBaseParser.id,
      parserVersion: psxKidBaseParser.version,
      disc,
      region: disc.region,
      exeName: disc.exeName,
      summary: {
        exe: disc.exeName,
        region: disc.region,
        entryCount: entries.length,
        s3dCount: tmdEntries.length,
        m3dCount: 0,
        wecCount: 0,
        cddataCount: cddataEntries.length,
        strCount: strEntries.length,
        experimental: true,
      },
      listResources: () => {
        assertActive();
        return entries.map((e) => ({ path: e.path, name: e.name, absLba: e.absLba, size: e.size }));
      },
      readResource,
      listS3D: () => tmdEntries.map((e) => ({ name: e.name, path: e.path, size: e.size, format: 'TMD' })),
      getS3D,
      listWEC: () => [],
      getWec: async () => null,
      getTextureCanvas: () => null,
      isS3DReferencedByWec: () => false,
      listUnifiedAssets,
      loadImages,
      listVideos,
      async scanXaTracks() {
        assertActive();
        const xaEntries = entries.filter((e) => e.path.endsWith('.XA') || e.path.endsWith('.XAR'));
        return xaScanner.scan(xaEntries, { form2_stride: disc.form2Stride });
      },
      async decodeXaTrackToWavBlob(track) {
        assertActive();
        return decodeXaWav(disc, track, { sample_rate: track?.sampleRate ?? 37800 });
      },
      decodeVideoFirstFrame,
      decodeVideoFrame,
      async readVideoFrameBytes(video, frameIndex = 0) {
        assertActive();
        const probed = await probeVideo(video);
        if (!probed || !probed.frames?.length) return null;
        const bs = await readStrFrameBitstream(disc, probed, frameIndex);
        return bs ? { ...bs, totalFrames: probed.frameCount, fps: probed.fps } : null;
      },
      async readVideoAudioRaw(video) {
        assertActive();
        const probed = await probeVideo(video);
        if (!probed || probed.audioSectors <= 0) return null;
        const raw = await disc.readRawSectors(probed.absLba, probed.sectors);
        return {
          raw,
          sectors: probed.sectors,
          sectorRaw: disc.sectorRaw,
          subhdrOffset: disc.subhdrOffset,
          channels: probed.audioChannels === 1 ? 1 : 2,
          sampleRate: probed.audioSampleRate || 37800,
        };
      },
      async readVideoAudioChunk(video, relSec = 0, count = 128, opts = {}) {
        assertActive();
        const probed = await probeVideo(video);
        if (!probed || probed.audioSectors <= 0) return null;
        const cfg = opts?.filterCh !== undefined && opts?.filterCh !== null
          ? { ...videoCfg(), audio_channel: opts.filterCh }
          : videoCfg();
        return readStrAudioChunkRaw(disc, probed, relSec, count, cfg);
      },
      async decodeVideoAudioToWavBlob(video, opts = {}) {
        assertActive();
        const probed = await probeVideo(video);
        const cfg = opts?.filterCh !== undefined && opts?.filterCh !== null
          ? { ...videoCfg(), audio_channel: opts.filterCh }
          : videoCfg();
        return probed && probed.audioSectors > 0 ? decodeStrAudioToWavBlob(disc, probed, cfg) : null;
      },
      async decodeVideoAudio(video, opts = {}) {
        assertActive();
        const probed = await probeVideo(video);
        const cfg = opts?.filterCh !== undefined && opts?.filterCh !== null
          ? { ...videoCfg(), audio_channel: opts.filterCh }
          : videoCfg();
        return probed && probed.audioSectors > 0 ? decodeStrAudioToWavBlob(disc, probed, cfg) : null;
      },
      async decodeTim(relPath) {
        const bytes = await readResource(relPath);
        return bytes ? decodeTimToCanvas(bytes) : null;
      },
      async listVabBanks() {
        assertActive();
        const rows = await mapLimit(vabContainerEntries, 6, async ({ rec, toc }) => {
          const vhSub = toc.find((e) => e.tag.trim().toUpperCase() === 'VH');
          const vbSub = toc.find((e) => e.tag.trim().toUpperCase() === 'VB');
          if (!vhSub || !vbSub) return null;
          try {
            const vhBytes = await readSubSlice(rec, vhSub.offset, vhSub.size);
            const vh = parseVabHeader(vhBytes);
            return vh ? { name: rec.path, path: rec.path, ...vh, vbOffset: vbSub.offset, vbSize: vbSub.size } : null;
          } catch {
            return null;
          }
        });
        return rows.filter(Boolean);
      },
      async decodeVabSampleToWavBlob(bankPath, sampleIndex, sampleRate = 11025) {
        assertActive();
        const rec = byPath.get(normalizePath(bankPath));
        if (!rec) return null;
        let toc = cddataTocCache.get(rec.path);
        if (!toc) {
          const head = await disc.readUserData(rec.absLba, Math.min(rec.size, 4096));
          toc = parseCddataToc(head, rec.size);
        }
        const vhSub = toc?.find((e) => e.tag.trim().toUpperCase() === 'VH');
        const vbSub = toc?.find((e) => e.tag.trim().toUpperCase() === 'VB');
        if (!vhSub || !vbSub) return null;
        const vhBytes = await readSubSlice(rec, vhSub.offset, vhSub.size);
        const vh = parseVabHeader(vhBytes);
        const sample = vh?.samples.find((s) => s.index === sampleIndex);
        if (!sample) return null;
        const sampleBytes = await readSubSlice(rec, vbSub.offset + sample.offset, sample.size);
        const pcm = decodeSpuAdpcm(sampleBytes);
        return pcmToWavBlob(pcm, 1, sampleRate);
      },
      async listTmdModels() {
        assertActive();
        const rows = await mapLimit(tmdEntries, 6, async (t) => {
          const rec = byPath.get(normalizePath(t.path));
          if (!rec) return null;
          try {
            const slice = await readSubSlice(rec, t.offset, t.size);
            const info = parseTmdInfo(slice);
            return info ? { name: t.name, path: t.path, ...info } : null;
          } catch {
            return null;
          }
        });
        return rows.filter(Boolean);
      },
      async listSeqTracks(relPath = 'CDDATA/0/0004.') {
        assertActive();
        const full = await readResource(relPath);
        if (!full) return [];
        const toc = parseCddataToc(full, full.byteLength) || [];
        const out = [];
        for (const sub of toc) {
          if (sub.tag.trim().toUpperCase() !== 'SEQ') continue;
          const hdr = parsePqesHeader(full.subarray(sub.offset, sub.offset + sub.size));
          if (hdr) out.push({ index: sub.index, path: relPath, size: sub.size, ...hdr });
        }
        return out;
      },
      async exportSeqToMidi(index, relPath = 'CDDATA/0/0004.') {
        assertActive();
        const full = await readResource(relPath);
        if (!full) return null;
        const toc = parseCddataToc(full, full.byteLength) || [];
        const sub = toc.find((e) => e.index === index && e.tag.trim().toUpperCase() === 'SEQ');
        if (!sub) return null;
        return convertPqesToMidi(full.subarray(sub.offset, sub.offset + sub.size));
      },
      dispose() {
        disposed = true;
        tmdCache.clear();
        cddataTocCache.clear();
        timCanvasCache.clear();
        strProber.clear();
        xaScanner.clear();
      },
    };
  },
};

export default psxKidBaseParser;
