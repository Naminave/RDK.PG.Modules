/**
 * 3DO PS1 parser module for RDK.PG (`psx/engines/3do/`).
 * Reuses hardware-standard PS1 decoders from `psx/common/` (ISO9660 Mode2, TIM, STR)
 * and integrates 3DO-specific `.TEX` (3HEX) and `.MDL`/`.CDL` (3MDL/AMDL) decoding
 * directly with the PlayGround 3D viewport (`listS3D`/`getS3D`/`getTextureCanvas`),
 * 2D library (`loadImages`), and Video tab (`listVideos`/`decodeVideoFrame`/`decodeVideoAudio`).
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
import { createCachedXaScanner, decodeXaTrackToWavBlob as decodeXaWav } from '../../common/audio/spu_xa.js';
import { decode3HexTextures } from './3hex.js';
import { decode3Mdl } from './3mdl.js';
import { buildMapWecLevel } from './3map.js';

export { decode3HexTextures, decode3Mdl, buildMapWecLevel };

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

function buildS3DBucketsFrom3Mdl(model, textures, texSlotBase) {
  // Group faces by texture index (or flat vertex-color bucket when untextured)
  const bucketsByKey = new Map();
  const getBucket = (key, pg, clut) => {
    let b = bucketsByKey.get(key);
    if (!b) {
      b = { pg, clut, semi: false, pos: [], uv: [], color: [] };
      bucketsByKey.set(key, b);
    }
    return b;
  };

  for (const face of model.faces) {
    const idxs = face.vidx;
    if (idxs.length < 3) continue;
    const hasTex = face.tex >= 0 && face.tex < textures.length;
    const pg = hasTex ? (texSlotBase + face.tex) : -1;
    const clut = 0;
    const b = getBucket(hasTex ? `t:${face.tex}` : 'flat', pg, clut);
    const tx = hasTex ? textures[face.tex] : null;
    const tw = tx ? Math.max(1, tx.width) : 1;
    const th = tx ? Math.max(1, tx.height) : 1;
    const cr = (face.color?.[0] ?? 180) / 255.0;
    const cg = (face.color?.[1] ?? 180) / 255.0;
    const cb = (face.color?.[2] ?? 180) / 255.0;

    // Triangulate triangle/quad (perimeter order 0-1-2, 0-2-3) and flip PS1 Y/Z down to Y-up
    const tris = idxs.length === 4 ? [[0, 1, 2], [0, 2, 3]] : [[0, 1, 2]];
    for (const [i0, i1, i2] of tris) {
      for (const ci of [i0, i1, i2]) {
        const v = model.verts[idxs[ci]];
        b.pos.push(v[0], -v[1], -v[2]);
        if (hasTex) {
          const uv = face.uv[ci] || [0, 0];
          b.uv.push(uv[0] / tw, 1.0 - uv[1] / th);
          // PS1 GPU textured primitive modulation uses 128 = 1.0x neutral (e.g. L3_BDMB=[82,128,136],
          // ARM01=[128,128,128], MC_RCH0=[240,240,240]).
          const mr = Math.min(1.0, (face.color?.[0] ?? 128) / 128.0);
          const mg = Math.min(1.0, (face.color?.[1] ?? 128) / 128.0);
          const mb = Math.min(1.0, (face.color?.[2] ?? 128) / 128.0);
          b.color.push(mr, mg, mb);
        } else {
          b.uv.push(0, 0);
          b.color.push(cr, cg, cb);
        }
      }
    }
  }

  return [...bucketsByKey.values()];
}

export const psx3doBaseParser = {
  id: 'psx-3do',
  version: '2.0.4',
  api_version: 1,
  platform: 'psx',
  engine: '3do-army-men-psx',
  experimental: true,

  canMount(file, config) {
    return Boolean(file && file.size >= 2352 * 32 && config && config.platform === 'psx' && config.parser_id === 'psx-3do');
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
    disc.region = matchedRegion ? matchedRegion[0] : 'USA';

    // Index all DATA/*.MDL and DATA/*.CDL, keeping .CDL distinct if it shares a stem with .MDL
    const modelEntries = new Map();
    const modelNamesSet = new Set();
    for (const e of entries) {
      if (e.path.startsWith('DATA/') && (e.path.endsWith('.MDL') || e.path.endsWith('.CDL'))) {
        const fileName = e.path.split('/').pop();
        modelNamesSet.add(fileName);
        modelEntries.set(fileName.toUpperCase(), e);
      }
    }
    const sortedModels = [...modelEntries.keys()].sort((a, b) => a.localeCompare(b));
    const modelCache = new Map();
    const texCanvasCache = new Map();
    const texSlotByStem = new Map();
    const strProber = createStrProber(disc, {
      form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
      video_fps: config.ui_and_video?.video_fps ?? 15,
    });
    const xaScanner = createCachedXaScanner(disc, { form2_stride: disc.form2Stride });
    let nextTexSlot = 100;
    let whiteCanvas = null;
    let disposed = false;
    const workerCodecsUrl = new URL('../../common/worker_codecs.js', import.meta.url).href;

    const assertActive = () => {
      if (disposed) throw new Error('[psx-3do] Session has been disposed.');
    };
    const readResource = async (relPath) => {
      assertActive();
      const rec = byPath.get(normalizePath(relPath));
      return rec ? disc.readUserData(rec.absLba, rec.size) : null;
    };
    const videoCfg = () => ({
      form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
      video_fps: config.ui_and_video?.video_fps ?? 15,
    });

    const getTextureCanvas = (pg) => {
      if (pg === -1) {
        if (!whiteCanvas && typeof document !== 'undefined') {
          whiteCanvas = rgbaToCanvas(new Uint8Array([255, 255, 255, 255]), 1, 1);
        }
        return whiteCanvas;
      }
      return texCanvasCache.get(pg) || null;
    };

    const readModel = async (nameOrStem, opts = {}) => {
      assertActive();
      const key = String(nameOrStem || '').toUpperCase().replace(/^DATA[\\/]/, '');
      const rec = modelEntries.get(key)
        || modelEntries.get(`${key}.MDL`)
        || modelEntries.get(`${key}.CDL`);
      if (!rec) return null;
      const stem = rec.path.split('/').pop().replace(/\.(MDL|CDL)$/i, '');
      let texRec = byPath.get(normalizePath(`DATA/${stem}.TEX`));
      if (!texRec && stem.includes('_')) {
        // Shared bank fallback (e.g. PAD_A.MDL / PAD_D.MDL -> DATA/PAD.TEX)
        const baseStem = stem.slice(0, stem.lastIndexOf('_'));
        texRec = byPath.get(normalizePath(`DATA/${baseStem}.TEX`));
      }
      const [mdlBytes, texBytes] = await Promise.all([
        disc.readUserData(rec.absLba, rec.size),
        texRec ? disc.readUserData(texRec.absLba, texRec.size) : Promise.resolve(null),
      ]);
      const model = decode3Mdl(mdlBytes, opts);
      if (!model) return null;
      const textures = texBytes ? decode3HexTextures(texBytes) : [];
      return { stem, source: rec.path, model, textures };
    };

    // Index all DATA/*.MAP heightfield levels (exposed via listWEC/getWec for 3D navigation).
    // Return { name, path, size } entries matching the psx-warthog / assetRegistry contract.
    const mapEntries = new Map();
    for (const e of entries) {
      if (e.path.startsWith('DATA/') && e.path.endsWith('.MAP') && e.size === 262144) {
        const stem = e.path.split('/').pop().replace(/\.MAP$/i, '');
        mapEntries.set(stem.toUpperCase(), e);
      }
    }
    const sortedWEC = [...mapEntries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([stem, rec]) => ({ name: `${stem}.MAP`, path: rec.path, size: rec.size, level: stem }));
    const mapCache = new Map();

    const getWec = async (nameOrEntry) => {
      assertActive();
      const rawName = typeof nameOrEntry === 'string'
        ? nameOrEntry
        : (nameOrEntry?.level || nameOrEntry?.name || nameOrEntry?.path || '');
      const stem = String(rawName).toUpperCase().replace(/^DATA[\\/]/, '').replace(/\.MAP$/i, '');
      if (mapCache.has(stem)) return mapCache.get(stem);
      const mapRec = mapEntries.get(stem);
      if (!mapRec) return null;
      const texRec = byPath.get(normalizePath(`DATA/${stem}.TEX`));
      const [mapBytes, texBytes] = await Promise.all([
        disc.readUserData(mapRec.absLba, mapRec.size),
        texRec ? disc.readUserData(texRec.absLba, texRec.size) : Promise.resolve(null),
      ]);
      const textures = texBytes ? decode3HexTextures(texBytes) : [];
      let baseSlot = texSlotByStem.get(`MAP:${stem}`);
      if (baseSlot === undefined) {
        baseSlot = nextTexSlot;
        nextTexSlot += Math.max(64, textures.length + 1);
        texSlotByStem.set(`MAP:${stem}`, baseSlot);
      }
      for (const tx of textures) {
        const slot = baseSlot + tx.index;
        if (!texCanvasCache.has(slot)) {
          const cvs = rgbaToCanvas(tx.rgba, tx.width, tx.height);
          if (cvs) texCanvasCache.set(slot, cvs);
        }
      }
      const level = buildMapWecLevel(stem, mapBytes, textures, baseSlot);
      if (level) mapCache.set(stem, level);
      return level;
    };

    const getS3D = async (nameOrStem) => {
      assertActive();
      const key = String(nameOrStem || '').toUpperCase().replace(/^DATA[\\/]/, '');
      if (modelCache.has(key)) return modelCache.get(key);
      const loaded = await readModel(key);
      if (!loaded) return null;
      let baseSlot = texSlotByStem.get(loaded.stem);
      if (baseSlot === undefined) {
        baseSlot = nextTexSlot;
        nextTexSlot += Math.max(16, loaded.textures.length + 1);
        texSlotByStem.set(loaded.stem, baseSlot);
      }
      for (const tx of loaded.textures) {
        const slot = baseSlot + tx.index;
        if (!texCanvasCache.has(slot)) {
          const cvs = rgbaToCanvas(tx.rgba, tx.width, tx.height);
          if (cvs) texCanvasCache.set(slot, cvs);
        }
      }
      const buckets = buildS3DBucketsFrom3Mdl(loaded.model, loaded.textures, baseSlot);
      let ft3 = 0;
      let ft4 = 0;
      for (const f of loaded.model.faces) {
        if (f.vidx.length === 4) ft4++;
        else if (f.vidx.length === 3) ft3++;
      }
      const result = {
        name: key,
        source: loaded.source,
        magic: loaded.model.magic,
        boneCount: loaded.model.boneCount,
        weapons: loaded.model.weapons,
        buckets,
        vCnt: loaded.model.nVerts,
        ft3,
        ft4,
        gt3: 0,
        gt4: 0,
        totalVerts: loaded.model.nVerts,
        totalFaces: loaded.model.faces.length,
      };
      modelCache.set(key, result);
      return result;
    };

    const timCanvasCache = new Map();
    const decodeTimRec = async (e) => {
      if (timCanvasCache.has(e.path)) return timCanvasCache.get(e.path);
      try {
        const bytes = await disc.readUserData(e.absLba, e.size);
        const decoded = decodeTimToCanvas(bytes);
        if (!decoded?.canvas) {
          timCanvasCache.set(e.path, null);
          return null;
        }
        const item = {
          name: e.path.split('/').pop(),
          path: e.path,
          kind: 'TIM',
          canvas: decoded.canvas,
          clutCount: decoded.clutCount || 1,
          clutIndex: decoded.clutIndex || 0,
          renderClut: decoded.renderClut || null,
          meta: `${decoded.width}×${decoded.height}`,
          wide: decoded.width > decoded.height * 1.6,
        };
        timCanvasCache.set(e.path, item);
        return item;
      } catch {
        timCanvasCache.set(e.path, null);
        return null;
      }
    };

    const loadImages = async () => {
      assertActive();
      const timEntries = entries.filter((e) => e.path.endsWith('.TIM'));
      const decoded = await mapLimit(timEntries, 6, (e) => decodeTimRec(e));
      return decoded.filter(Boolean);
    };

    const probeVideo = async (video, { full = true } = {}) => {
      const p = typeof video === 'string' ? video : video?.path;
      if (!p) return null;
      const rec = byPath.get(normalizePath(p));
      if (!rec) return null;
      return strProber.probe(rec, { full, cfg: videoCfg() });
    };

    const listVideos = async () => {
      assertActive();
      const strEntries = entries.filter((e) => e.path.endsWith('.STR'));
      const probed = await mapLimit(strEntries, 6, (e) => probeVideo(e, { full: false }));
      return probed.filter((p) => p && !p.isAudioOnly);
    };

    const decodeVideoFirstFrame = async (video) => {
      assertActive();
      const p = typeof video === 'string' ? video : video?.path;
      const rec = p ? byPath.get(normalizePath(p)) : null;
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
      for (const name of sortedModels) {
        assets.push({
          id: `s3d:${name}`,
          kind: 'model3d',
          format: name.endsWith('.CDL') ? 'CDL' : 'MDL',
          source: 'DATA',
          name,
          meta: '3DO PSX 3D model',
          badge: name.endsWith('.CDL') ? '.CDL' : '.MDL',
          role: 'play',
          ref: name,
        });
      }
      for (const w of sortedWEC) {
        assets.push({
          id: `wec:${w.name}`,
          kind: 'level',
          format: 'MAP',
          source: 'DATA',
          name: w.level || w.name.replace(/\.MAP$/i, ''),
          meta: '3DO heightfield level',
          badge: '.MAP',
          role: 'play',
          ref: w,
        });
      }
      for (const e of entries) {
        if (!e.path.endsWith('.TIM')) continue;
        const shortName = e.path.split('/').pop();
        assets.push({
          id: `img:${shortName}:tim`,
          kind: 'image',
          format: 'TIM',
          source: 'ISO9660',
          name: shortName,
          meta: `${e.size} B`,
          badge: 'TIM',
          role: 'play',
          ref: { name: shortName, path: e.path, size: e.size },
          getThumbnail: async () => await decodeTimRec(e),
        });
      }
      const strEntries = entries.filter((e) => e.path.endsWith('.STR'));
      const probedStr = await mapLimit(strEntries, 6, (e) => probeVideo(e, { full: false }));
      for (let i = 0; i < strEntries.length; i++) {
        const e = strEntries[i];
        const p = probedStr[i];
        if (p?.isAudioOnly) {
          assets.push({
            id: `strxa:${e.path}`,
            kind: 'audio',
            format: 'XA',
            source: 'Audio',
            name: e.name,
            meta: `CD-XA audio stream (${Math.round(e.size / 1024)} KB)`,
            badge: '.XA STR',
            role: 'play',
            ref: { name: e.name, path: e.path, size: e.size, format: 'xa_str' },
          });
          continue;
        }
        assets.push({
          id: `str:${e.path}`,
          kind: 'video',
          format: 'STR',
          source: 'FMV',
          name: e.name,
          meta: `STR stream (${Math.round(e.size / 1024)} KB)`,
          badge: '.STR',
          role: 'play',
          ref: { path: e.path, name: e.name, size: e.size },
          getThumbnail: async () => (await decodeVideoFirstFrame(e))?.canvas || null,
        });
      }
      return assets;
    };

    return {
      parserId: psx3doBaseParser.id,
      disc,
      workerCodecsUrl,
      capabilities: [
        'headless_resources',
        'unified_assets',
        's3d',
        'vertex_colors',
        '3hex_textures',
        '3mdl_amdl_meshes',
        'amdl_skeleton',
        'map_terrain_wec',
        'wec',
        'images',
        'tim_raw_textures',
        'audio_xa',
        'video_str',
        'worker_codecs',
      ],
      summary: {
        exe: disc.exeName,
        region: disc.region,
        entries: entries.length,
        entryCount: entries.length,
        s3dCount: sortedModels.length,
        m3dCount: 0,
        wecCount: sortedWEC.length,
      },
      listResources: () => {
        assertActive();
        return entries.map((e) => ({ path: e.path, name: e.name, absLba: e.absLba, size: e.size }));
      },
      readResource,
      listS3D: () => [...sortedModels],
      getS3D,
      listWEC: () => [...sortedWEC],
      getWec,
      getTextureCanvas,
      isS3DReferencedByWec: () => true,
      readModel,
      listUnifiedAssets,
      loadImages,
      listVideos,
      async scanXaTracks() {
        assertActive();
        const xaEntries = entries.filter((e) => e.path.endsWith('.XA') || e.path.endsWith('.XAR'));
        const found = await xaScanner.scan(xaEntries, { form2_stride: disc.form2Stride });
        return found.map((tr) => ({
          ...tr,
          label: `${String(tr.sourcePath || '').split('/').pop()} · Ch${tr.ch} #${tr.track} (${tr.channels === 1 ? 'Mono' : 'Stereo'} ${tr.sampleRate} Hz)`,
        }));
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
        modelCache.clear();
        mapCache.clear();
        timCanvasCache.clear();
        texCanvasCache.clear();
        texSlotByStem.clear();
        strProber.clear();
        xaScanner.clear();
        whiteCanvas = null;
      },
    };
  },
};

export default psx3doBaseParser;
