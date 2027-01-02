/**
 * Experimental Luxoflux PS1 parser module for RDK.PG (`psx/engines/luxoflux/`).
 * Reuses hardware-standard PS1 decoders from `psx/common/` (ISO9660 Mode2, TIM, STR, XA, SPU ADPCM)
 * and parses Luxoflux's IFF `FORM`/`TERR`/`TERRXLSC`/`XOBF` containers verified in
 * *Vigilante 8 (Europe) (Demo)* (`V8DEMO.EXE`: `func_8002A030`, `func_8002A148`, `func_800222EC`,
 * `func_8004B804`):
 *   - `FORM` IFF chunks (big-endian u32 size, 2-byte aligned)
 *   - `XOBF` `"BIN "` headers (`nMesh, offM, nUnk, offU, nTex, offT` — `539/539` meshes, `796/796` TIMs)
 *   - `OILFIELD.EXP` extra TIM chunks (`XBMP`, `XBGM`, `XRTP` @ `+0x0C`)
 *   - `.SND` / embedded `"SND "` SPU ADPCM banks (`u16 count, u16 spu_div8`, exact `diff=0`)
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

function ascii4(bytes, off) {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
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
 * Walk a Luxoflux big-endian IFF `FORM` buffer (`V8DEMO.EXE func_8002A030`).
 */
export function parseLuxoIffChunks(bytes, start = 0, end = bytes?.byteLength || 0, depth = 0, out = []) {
  if (!bytes || start + 8 > end) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    const tag = ascii4(bytes, pos);
    const size = dv.getUint32(pos + 4, false);
    const body = pos + 8;
    const next = body + size + (size & 1);
    if (next <= pos || body + size > bytes.byteLength) break;
    if (tag === 'FORM' && size >= 4) {
      const formType = ascii4(bytes, body);
      out.push({ tag, formType, offset: pos, bodyOffset: body + 4, size: size - 4, depth });
      if (depth < 4) parseLuxoIffChunks(bytes, body + 4, body + size, depth + 1, out);
    } else {
      out.push({ tag, formType: null, offset: pos, bodyOffset: body, size, depth });
    }
    pos = next;
  }
  return out;
}

/**
 * Parse a Luxoflux `.SND` / embedded `"SND "` ADPCM bank (`V8DEMO.EXE func_8004B804`, `diff=0`).
 */
export function parseLuxoSndBank(bytes) {
  if (!bytes || bytes.byteLength < 4) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint16(0, true);
  const spuBytes = dv.getUint16(2, true) << 3;
  const payloadOffset = 4 + count * 4;
  if (payloadOffset + spuBytes > bytes.byteLength) return null;
  const entries = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      index: i,
      offset: dv.getUint16(4 + i * 4, true) << 3,
      pitch: dv.getUint16(6 + i * 4, true),
    });
  }
  for (let i = 0; i < entries.length; i++) {
    const nextOff = i + 1 < entries.length ? entries[i + 1].offset : spuBytes;
    entries[i].size = Math.max(0, nextOff - entries[i].offset);
  }
  return { count, spuBytes, payloadOffset, exactSize: payloadOffset + spuBytes === bytes.byteLength, entries };
}

/**
 * Parse a Luxoflux `XOBF` `"BIN "` header (`V8DEMO.EXE func_800222EC`).
 */
export function parseLuxoXobfBinHeader(bytes) {
  if (!bytes || bytes.byteLength < 24) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    nMesh: dv.getInt32(0, true),
    offM: dv.getInt32(4, true),
    nUnk: dv.getInt32(8, true),
    offU: dv.getInt32(12, true),
    nTex: dv.getInt32(16, true),
    offT: dv.getInt32(20, true),
  };
}

// Verified exact 16 x (u16 xobf_sz, u16 gpu_sz) table from V8DEMO.EXE @ 0x8005DDF8 (64 B).
export const V8_PRIM_XOBF_SIZES = Object.freeze([
  12, 28, 20, 28, 12, 20, 12, 20, 16, 24, 12, 24, 20, 20, 0, 20,
]);

/**
 * Decode a Luxoflux `XOBF` `"BIN "` container into PlayGround S3D buckets.
 * Uses the exact primitive sizes from `V8DEMO.EXE @ 0x8005DDF8`.
 */
export function parseLuxoXobfToS3D(binBytes, name = 'xobf_model') {
  const hdr = parseLuxoXobfBinHeader(binBytes);
  if (!hdr || hdr.nMesh <= 0 || hdr.offM < 0) return null;
  const dv = new DataView(binBytes.buffer, binBytes.byteOffset, binBytes.byteLength);
  const bucketMap = new Map();
  const getBucket = (texIdx = -1) => {
    const key = String(texIdx);
    if (!bucketMap.has(key)) {
      bucketMap.set(key, { pg: -1, texIdx, clut: 0, semi: false, pos: [], uv: [], color: [] });
    }
    return bucketMap.get(key);
  };
  let ft3 = 0;
  let ft4 = 0;
  let totalVerts = 0;

  for (let mi = 0; mi < hdr.nMesh; mi++) {
    const ptrOff = hdr.offM + mi * 4;
    if (ptrOff + 4 > binBytes.byteLength) break;
    const m = hdr.offM + dv.getInt32(ptrOff, true);
    if (m < 0 || m + 24 > binBytes.byteLength) continue;
    const nVerts = dv.getUint16(m, true);
    const vOff = m + dv.getInt32(m + 4, true);
    const nPrims = dv.getUint16(m + 16, true);
    let p = m + dv.getInt32(m + 20, true);
    totalVerts += nVerts;

    const pushV = (bucket, vi, u, v, cr, cg, cb) => {
      if (vi < 0 || vi >= nVerts) return;
      const vo = vOff + vi * 8;
      if (vo + 6 > binBytes.byteLength) return;
      bucket.pos.push(dv.getInt16(vo, true), -dv.getInt16(vo + 2, true), -dv.getInt16(vo + 4, true));
      bucket.uv.push(u / 256, v / 256);
      bucket.color.push(cr, cg, cb);
    };

    for (let pi = 0; pi < nPrims && p + 4 <= binBytes.byteLength; pi++) {
      const idx = binBytes[p + 3] & 0x0F;
      const xsz = V8_PRIM_XOBF_SIZES[idx];
      if (!xsz || p + xsz > binBytes.byteLength) break;
      const cr = Math.min(1, binBytes[p] / 128);
      const cg = Math.min(1, binBytes[p + 1] / 128);
      const cb = Math.min(1, binBytes[p + 2] / 128);
      if (idx === 5) {
        // FT3 textured (20B): rgb, type, i0,i1,i2 (+4..+10), u0,v0,u1,v1,u2,v2 (+12..+17), texIdx (+18)
        const texIdx = dv.getUint16(p + 18, true) & 0x3FFF;
        const bucket = getBucket(texIdx);
        const i0 = dv.getUint16(p + 4, true);
        const i1 = dv.getUint16(p + 6, true);
        const i2 = dv.getUint16(p + 8, true);
        pushV(bucket, i0, binBytes[p + 12], binBytes[p + 13], cr, cg, cb);
        pushV(bucket, i1, binBytes[p + 14], binBytes[p + 15], cr, cg, cb);
        pushV(bucket, i2, binBytes[p + 16], binBytes[p + 17], cr, cg, cb);
        ft3 += 1;
      } else if (idx === 0 || idx === 4) {
        const bucket = getBucket(-1);
        const i0 = dv.getUint16(p + 4, true);
        const i1 = dv.getUint16(p + 6, true);
        const i2 = dv.getUint16(p + 8, true);
        pushV(bucket, i0, 0, 0, cr, cg, cb);
        pushV(bucket, i1, 0, 0, cr, cg, cb);
        pushV(bucket, i2, 0, 0, cr, cg, cb);
        ft3 += 1;
      } else if (idx === 9) {
        // FT4 textured (24B): rgb, type, i0..i3 (+4..+11), u0,v0..u3,v3 (+12..+19), texIdx (+20)
        const texIdx = dv.getUint16(p + 20, true) & 0x3FFF;
        const bucket = getBucket(texIdx);
        const idxs = [dv.getUint16(p + 4, true), dv.getUint16(p + 6, true), dv.getUint16(p + 8, true), dv.getUint16(p + 10, true)];
        const uvs = [[binBytes[p + 12], binBytes[p + 13]], [binBytes[p + 14], binBytes[p + 15]], [binBytes[p + 16], binBytes[p + 17]], [binBytes[p + 18], binBytes[p + 19]]];
        for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]]) {
          pushV(bucket, idxs[a], uvs[a][0], uvs[a][1], cr, cg, cb);
          pushV(bucket, idxs[b], uvs[b][0], uvs[b][1], cr, cg, cb);
          pushV(bucket, idxs[c], uvs[c][0], uvs[c][1], cr, cg, cb);
        }
        ft4 += 1;
      } else if (idx === 13) {
        // FT4 lit textured (20B): rgb, type, i0..i3 (+4..+11), u0,v0..u2,v2 (+12..+17), texIdx (+18)
        const texIdx = dv.getUint16(p + 18, true) & 0x3FFF;
        const bucket = getBucket(texIdx);
        const idxs = [dv.getUint16(p + 4, true), dv.getUint16(p + 6, true), dv.getUint16(p + 8, true), dv.getUint16(p + 10, true)];
        const uvs = [[binBytes[p + 12], binBytes[p + 13]], [binBytes[p + 14], binBytes[p + 15]], [binBytes[p + 16], binBytes[p + 17]], [binBytes[p + 12], binBytes[p + 17]]];
        for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]]) {
          pushV(bucket, idxs[a], uvs[a][0], uvs[a][1], cr, cg, cb);
          pushV(bucket, idxs[b], uvs[b][0], uvs[b][1], cr, cg, cb);
          pushV(bucket, idxs[c], uvs[c][0], uvs[c][1], cr, cg, cb);
        }
        ft4 += 1;
      } else if (idx === 8 || idx === 12 || idx === 15) {
        const bucket = getBucket(-1);
        const i0 = dv.getUint16(p + 4, true);
        const i1 = dv.getUint16(p + 6, true);
        const i2 = dv.getUint16(p + 8, true);
        const i3 = dv.getUint16(p + 10, true);
        for (const [a, b, c] of [[i0, i1, i2], [i0, i2, i3]]) {
          pushV(bucket, a, 0, 0, cr, cg, cb);
          pushV(bucket, b, 0, 0, cr, cg, cb);
          pushV(bucket, c, 0, 0, cr, cg, cb);
        }
        ft4 += 1;
      } else if (idx === 10) {
        p += dv.getUint16(p + 10, true) * 4;
      }
      p += xsz;
    }
  }

  return {
    name,
    vCnt: totalVerts,
    ft3,
    ft4,
    gt3: 0,
    gt4: 0,
    buckets: [...bucketMap.values()],
  };
}

export const psxLuxofluxBaseParser = {
  id: 'psx-luxoflux',
  version: '2.0.4',
  api_version: 1,
  platform: 'psx',
  engine: 'luxoflux-psx',
  experimental: true,

  canMount(file, config) {
    return Boolean(file && file.size >= 2352 * 32 && config && config.platform === 'psx' && config.parser_id === 'psx-luxoflux');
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
    disc.region = matchedRegion ? matchedRegion[0] : 'EUR';

    let disposed = false;
    const assertActive = () => {
      if (disposed) throw new Error(`[${psxLuxofluxBaseParser.id}] Session has been disposed.`);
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
    const timEntries = entries.filter((e) => e.path.toUpperCase().endsWith('.TIM'));
    const expEntries = entries.filter((e) => e.path.toUpperCase().endsWith('.EXP'));
    const sndEntries = entries.filter((e) => e.path.toUpperCase().endsWith('.SND'));
    const sndCache = new Map();
    const expRawCache = new Map();
    const expChunksCache = new Map();
    const xobfCache = new Map();
    const timCanvasCache = new Map();
    const texCanvasCache = new Map();
    const texSlotByKey = new Map();
    let nextTexSlot = 100;
    const allocTexSlot = (key, canvas) => {
      if (texSlotByKey.has(key)) return texSlotByKey.get(key);
      const slot = nextTexSlot++;
      texSlotByKey.set(key, slot);
      texCanvasCache.set(slot, canvas);
      return slot;
    };

    const getExpData = async (recOrPath) => {
      const key = normalizePath(typeof recOrPath === 'string' ? recOrPath : recOrPath?.path);
      if (expRawCache.has(key)) return expRawCache.get(key);
      const rec = typeof recOrPath === 'string' ? byPath.get(key) : recOrPath;
      if (!rec) return null;
      const raw = await readEntry(rec);
      expRawCache.set(key, raw);
      expChunksCache.set(key, parseLuxoIffChunks(raw));
      return raw;
    };

    const xobfCatalog = [];
    const expImageMeta = [];
    const expLoaded = await mapLimit(expEntries, 6, async (rec) => {
      try {
        const raw = await getExpData(rec);
        const chunks = expChunksCache.get(normalizePath(rec.path)) || [];
        return { rec, raw, chunks };
      } catch {
        return null;
      }
    });
    for (const item of expLoaded) {
      if (!item) continue;
      const { rec, raw, chunks } = item;
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      let binIdx = 0;
      for (const ch of chunks) {
        if (ch.tag === 'BIN ') {
          xobfCatalog.push({
            name: `${rec.path}:XOBF_${String(binIdx).padStart(2, '0')}`,
            path: rec.path,
            binIndex: binIdx,
            bodyOffset: ch.bodyOffset,
            size: ch.size,
            format: 'XOBF',
          });
          binIdx += 1;
          const bin = raw.subarray(ch.bodyOffset, ch.bodyOffset + ch.size);
          const hdr = parseLuxoXobfBinHeader(bin);
          if (hdr && hdr.nTex > 0 && hdr.offT >= 0) {
            const limit = Math.min(hdr.nTex, 4);
            for (let ti = 0; ti < limit; ti++) {
              const ptrOff = hdr.offT + ti * 4;
              if (ptrOff + 4 > bin.byteLength) break;
              const texOff = hdr.offT + dv.getInt32(ch.bodyOffset + ptrOff, true);
              if (texOff >= 0 && texOff + 20 <= bin.byteLength) {
                expImageMeta.push({
                  id: `img:${rec.path}:XOBF#${ti}`,
                  name: `${rec.path}:XOBF#${ti}`,
                  path: rec.path,
                  tag: 'XOBF TIM',
                  sliceStart: ch.bodyOffset + texOff,
                  sliceEnd: ch.bodyOffset + bin.byteLength,
                });
              }
            }
          }
        } else if (ch.tag === 'XBMP' || ch.tag === 'XBGM' || ch.tag === 'XRTP') {
          const start = ch.tag === 'XRTP' ? ch.bodyOffset + 12 : ch.bodyOffset;
          expImageMeta.push({
            id: `img:${rec.path}:${ch.tag}:${ch.offset}`,
            name: `${rec.path}:${ch.tag}`,
            path: rec.path,
            tag: ch.tag,
            sliceStart: start,
            sliceEnd: ch.bodyOffset + ch.size,
          });
        }
      }
    }

    const getS3D = async (entryOrName) => {
      assertActive();
      const name = typeof entryOrName === 'string' ? entryOrName : entryOrName?.name;
      if (!name) return null;
      if (xobfCache.has(name)) return xobfCache.get(name);
      const ref = xobfCatalog.find((e) => e.name === name);
      if (!ref) return null;
      const raw = await getExpData(ref.path);
      if (!raw) return null;
      const bin = raw.subarray(ref.bodyOffset, ref.bodyOffset + ref.size);
      const s3d = parseLuxoXobfToS3D(bin, ref.name);
      if (!s3d) return null;
      // Pre-decode embedded TIMs into texture slot cache so getTextureCanvas() works
      const hdr = parseLuxoXobfBinHeader(bin);
      if (hdr && hdr.nTex > 0 && hdr.offT >= 0 && typeof document !== 'undefined') {
        const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
        const limit = Math.min(hdr.nTex, 8);
        for (let ti = 0; ti < limit; ti++) {
          const ptrOff = hdr.offT + ti * 4;
          if (ptrOff + 4 > bin.byteLength) break;
          const texOff = hdr.offT + dv.getInt32(ptrOff, true);
          if (texOff < 0 || texOff + 20 > bin.byteLength) continue;
          const decoded = decodeTimToCanvas(bin.subarray(texOff));
          if (decoded?.canvas) allocTexSlot(`${ref.name}#t${ti}`, decoded.canvas);
        }
      }
      xobfCache.set(name, s3d);
      return s3d;
    };

    const loadSndBank = async (relPath) => {
      const key = normalizePath(relPath);
      if (sndCache.has(key)) return sndCache.get(key);
      const raw = await readResource(relPath);
      if (!raw) return null;
      const parsed = parseLuxoSndBank(raw);
      if (!parsed) return null;
      const bank = { path: relPath, raw, ...parsed };
      sndCache.set(key, bank);
      return bank;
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

    const decodeStandaloneTim = async (rec) => {
      if (timCanvasCache.has(rec.path)) return timCanvasCache.get(rec.path);
      try {
        const decoded = decodeTimToCanvas(await readEntry(rec));
        if (!decoded?.canvas) {
          timCanvasCache.set(rec.path, null);
          return null;
        }
        const item = {
          name: rec.path,
          path: rec.path,
          kind: 'TIM',
          meta: `${decoded.width}×${decoded.height}`,
          width: decoded.width,
          height: decoded.height,
          clutCount: decoded.clutCount || 1,
          clutIndex: decoded.clutIndex || 0,
          renderClut: decoded.renderClut || null,
          canvas: decoded.canvas,
        };
        timCanvasCache.set(rec.path, item);
        return item;
      } catch {
        timCanvasCache.set(rec.path, null);
        return null;
      }
    };

    const decodeExpImageMeta = async (metaEntry) => {
      if (timCanvasCache.has(metaEntry.id)) return timCanvasCache.get(metaEntry.id);
      try {
        const raw = await getExpData(metaEntry.path);
        if (!raw) return null;
        const decoded = decodeTimToCanvas(raw.subarray(metaEntry.sliceStart, metaEntry.sliceEnd));
        if (!decoded?.canvas) {
          timCanvasCache.set(metaEntry.id, null);
          return null;
        }
        const item = {
          name: metaEntry.name,
          path: metaEntry.path,
          kind: 'TIM',
          meta: `${decoded.width}×${decoded.height} · ${metaEntry.tag}`,
          width: decoded.width,
          height: decoded.height,
          clutCount: decoded.clutCount || 1,
          clutIndex: decoded.clutIndex || 0,
          renderClut: decoded.renderClut || null,
          canvas: decoded.canvas,
        };
        timCanvasCache.set(metaEntry.id, item);
        return item;
      } catch {
        timCanvasCache.set(metaEntry.id, null);
        return null;
      }
    };

    const loadImages = async () => {
      assertActive();
      const maxFromExp = Number(config.formats?.exp_iff?.max_preview_images ?? 32);
      const [tims, exps] = await Promise.all([
        mapLimit(timEntries, 6, (rec) => decodeStandaloneTim(rec)),
        mapLimit(expImageMeta.slice(0, maxFromExp), 6, (m) => decodeExpImageMeta(m)),
      ]);
      return [...tims.filter(Boolean), ...exps.filter(Boolean)];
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
      for (const x of xobfCatalog) {
        assets.push({
          id: `s3d:${x.name}`,
          kind: 'model3d',
          format: 'XOBF',
          source: x.path,
          name: x.name,
          meta: `XOBF geometry (${Math.round(x.size / 1024)} KB)`,
          badge: 'XOBF',
          role: 'play',
          ref: x.name,
        });
      }
      for (const rec of timEntries) {
        assets.push({
          id: `img:${rec.path}:tim`,
          kind: 'image',
          format: 'TIM',
          source: 'ISO9660',
          name: rec.path,
          meta: `${rec.size} B`,
          badge: 'TIM',
          role: 'play',
          ref: { name: rec.path, path: rec.path, size: rec.size },
          getThumbnail: async () => await decodeStandaloneTim(rec),
        });
      }
      const maxFromExp = Number(config.formats?.exp_iff?.max_preview_images ?? 32);
      for (const m of expImageMeta.slice(0, maxFromExp)) {
        assets.push({
          id: m.id,
          kind: 'image',
          format: 'TIM',
          source: m.path,
          name: m.name,
          meta: m.tag,
          badge: 'TIM',
          role: 'play',
          ref: { name: m.name, path: m.path },
          getThumbnail: async () => await decodeExpImageMeta(m),
        });
      }
      for (const rec of sndEntries) {
        assets.push({
          id: `sfx:${rec.path}`,
          kind: 'audio',
          format: 'ADPCM',
          source: 'Audio',
          name: rec.path,
          meta: `Luxoflux SND (${Math.round(rec.size / 1024)} KB)`,
          badge: '.SND',
          role: 'play',
          ref: { name: rec.path, path: rec.path, size: rec.size, format: 'luxo_snd_adpcm' },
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
      parserId: psxLuxofluxBaseParser.id,
      parserVersion: psxLuxofluxBaseParser.version,
      disc,
      region: disc.region,
      exeName: disc.exeName,
      summary: {
        exe: disc.exeName,
        region: disc.region,
        entryCount: entries.length,
        s3dCount: xobfCatalog.length,
        m3dCount: 0,
        wecCount: 0,
        expCount: expEntries.length,
        sndCount: sndEntries.length,
        timCount: timEntries.length,
        strCount: strEntries.length,
        experimental: true,
      },
      listResources: () => {
        assertActive();
        return entries.map((e) => ({ path: e.path, name: e.name, absLba: e.absLba, size: e.size }));
      },
      readResource,
      listS3D: () => xobfCatalog.map((e) => ({ name: e.name, path: e.path, size: e.size, format: 'XOBF' })),
      getS3D,
      listWEC: () => [],
      getWec: async () => null,
      getTextureCanvas: (pg) => texCanvasCache.get(pg) || null,
      isS3DReferencedByWec: () => false,
      listUnifiedAssets,
      loadImages,
      listVideos,
      async listSfxBanks() {
        assertActive();
        return sndEntries.map((e) => ({ name: e.path, path: e.path, size: e.size, format: 'luxo_snd_adpcm' }));
      },
      async listSfxSamples(bankOrPath) {
        assertActive();
        const path = typeof bankOrPath === 'string' ? bankOrPath : bankOrPath?.path;
        if (!path) return [];
        const bank = await loadSndBank(path);
        return bank ? bank.entries.map((e) => ({ ...e, bankPath: bank.path, sampleRate: 11025 })) : [];
      },
      async decodeSfxSampleToWavBlob(sample, sampleRate = 11025) {
        assertActive();
        if (!sample?.bankPath) return null;
        const bank = await loadSndBank(sample.bankPath);
        if (!bank) return null;
        const start = bank.payloadOffset + sample.offset;
        const pcm = decodeSpuAdpcm(bank.raw.subarray(start, start + sample.size));
        return pcmToWavBlob(pcm, 1, sampleRate);
      },
      async decodeSfxBank(bankOrPath, sampleRate = 11025) {
        assertActive();
        const path = typeof bankOrPath === 'string' ? bankOrPath : bankOrPath?.path;
        if (!path) return null;
        const bank = await loadSndBank(path);
        if (!bank) return null;
        const wavs = bank.entries.map((entry, idx) => {
          const start = bank.payloadOffset + entry.offset;
          const slice = bank.raw.subarray(start, start + entry.size);
          const pcm = decodeSpuAdpcm(slice);
          let h = 0x811c9dc5;
          for (let i = 0; i < slice.length; i += 4) {
            h ^= slice[i];
            h = Math.imul(h, 0x01000193);
          }
          return {
            idx,
            hz: sampleRate,
            hash: (h >>> 0).toString(16).padStart(8, '0').toUpperCase(),
            durationS: +(pcm.length / sampleRate).toFixed(2),
            pcm,
          };
        });
        return { nSfx: bank.entries.length, wavs };
      },
      pcmToWavBlob,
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
      dispose() {
        disposed = true;
        xobfCache.clear();
        expRawCache.clear();
        expChunksCache.clear();
        timCanvasCache.clear();
        texCanvasCache.clear();
        texSlotByKey.clear();
        sndCache.clear();
        strProber.clear();
        xaScanner.clear();
      },
    };
  },
};

export default psxLuxofluxBaseParser;
