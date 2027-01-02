/**
 * Unified config-driven PS1 Warthog engine/middleware parser plugin for RDK.PG.
 * Zero game-specific hardcoded paths: every container, directory, and embedded
 * asset exception is declared in the game's config.json.
 * Contract: { id, version, api_version, platform, canMount(file, cfg), mount(file, cfg) -> session }
 */
import { Mode2DiscReader } from '../../common/disc/iso9660_mode2.js';
import { unpackConcat } from './concat.js';
import { decodeTimToCanvas, decodeRawToCanvas, decodeRawIndexedToCanvas, decodeClutRgba } from '../../common/textures/tim.js';
import { decodeBotInfAtlas, buildSpriteSheetAnimation } from './bot_inf.js';
import { createCachedXaScanner, decodeXaTrackToWavBlob, pcmToWavBlob } from '../../common/audio/spu_xa.js';
import { decodeSfxBank } from './sfx_bank.js';
import { parseS3DGeometry, parseM3DAnimated, parseM3A, inferSiblingM3ATrack, m3aMatchesM3D, parseVCT, parseWecLevel, parseOverlayFloorTable } from './warthog_3d.js';
import {
  shouldAdvanceModelAnimation,
  buildM3AFramePatches,
  buildS3DFramePatches,
  getActorExpressions,
  resolveExpressionFrame,
  resolveAutoBlinkFrame,
} from './warthog_m3a.js';
import { decodeActionScripts } from './action_scripts.js';
import { parseXadTable } from './xad.js';
import { parseContainerTail } from './container_tail.js';
import { probeAndDecodeBs, parseBsHeader } from '../../common/video/mdec.js';
import { createStrProber, readStrFrameBitstream, decodeStrFirstFrameToRgba, decodeStrFrameToRgba, decodeStrAudioToWavBlob, readStrAudioChunkRaw } from '../../common/video/psx_str.js';
import { parseDemoInput, formatPsxButtons } from '../../common/input/pad.js';

const DEFAULT_TIM16_SIGNATURE = new Uint8Array([0x10, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x00FF]).buffer)[0] === 0xFF;
const yieldToUi = () => new Promise((resolve) => setTimeout(resolve, 0));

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

function normalizeDiscPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toUpperCase();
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

function joinDiscPath(dir, filename) {
  const cleanDir = normalizeDiscPath(dir);
  const cleanName = String(filename || '').replace(/^[\\/]+/, '').replace(/\//g, '\\').toUpperCase();
  return cleanDir ? `${cleanDir}\\${cleanName}` : cleanName;
}

function parseOffsetValue(val) {
  if (Number.isInteger(val) && val >= 0) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^0x[0-9a-f]+$/i.test(trimmed)) return parseInt(trimmed, 16);
    if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  }
  return -1;
}

function parseHexSignature(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
    return DEFAULT_TIM16_SIGNATURE;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function deriveEmbeddedName(containerName, index) {
  const stem = String(containerName || 'EMBED').replace(/\.[^.]+$/, '');
  return `${stem}_EMB_${String(index).padStart(3, '0')}.TIM`;
}

function detectBuildVariant(config, disc, resourceLba, entryCount) {
  const builds = config?.builds;
  if (!builds || typeof builds !== 'object' || Array.isArray(builds)) return null;
  const supportedFields = new Set(['exe', 'volume_id', 'resource_lba', 'resource_entries']);
  const matches = [];
  for (const [id, build] of Object.entries(builds)) {
    const identity = build?.identity;
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) continue;
    const fields = Object.keys(identity);
    if (!fields.length) continue;
    const unsupported = fields.filter((field) => !supportedFields.has(field));
    if (unsupported.length) {
      throw new TypeError(`Unsupported build identity field(s) for ${id}: ${unsupported.join(', ')}.`);
    }
    const matchesIdentity = fields.every((field) => {
      const expected = identity[field];
      if (field === 'exe') return String(expected).toUpperCase() === disc.exeName;
      if (field === 'volume_id') return String(expected).trim().toUpperCase() === disc.volumeId.toUpperCase();
      if (field === 'resource_lba') return Number(expected) === resourceLba;
      return Number(expected) === entryCount;
    });
    if (matchesIdentity) matches.push({ id, config: build });
  }
  if (matches.length > 1) {
    throw new Error(`Disc matches multiple configured builds: ${matches.map((build) => build.id).join(', ')}.`);
  }
  return matches[0] || null;
}

export const psxWarthogParser = {
  id: 'psx-warthog',
  version: '2.1.13',
  api_version: 1,
  platform: 'psx',

  canMount(file, config) {
    return Boolean(file && file.size >= 2352 * 32 && config && config.platform === 'psx');
  },

  async mount(file, config) {
    const discCfg = config?.disc || {};
    const resourceContainer = discCfg.resource_container;
    const exeAnchor = discCfg.exe_anchor;
    if (typeof resourceContainer !== 'string' || !resourceContainer.trim()) {
      throw new Error('Config is missing required disc.resource_container.');
    }
    if (typeof exeAnchor !== 'string' || !exeAnchor.length) {
      throw new Error('Config is missing required disc.exe_anchor.');
    }

    const disc = new Mode2DiscReader(file, discCfg);
    await disc.mountIso();
    const declaredEntryCounts = [
      ...Object.values(config.regions || {}).map((region) => region?.resource_entries),
      ...Object.values(config.builds || {}).map((build) => build?.identity?.resource_entries),
    ].filter((count) => Number.isSafeInteger(count) && count > 0);
    const maxResourceEntries = Math.max(256, ...declaredEntryCounts);
    const resourceToc = await disc.readResourceToc(resourceContainer, exeAnchor, maxResourceEntries);
    const { entries } = resourceToc;
    const byPath = new Map(entries.map((e) => [normalizeDiscPath(e.path), e]));
    const matchedRegion = Object.entries(config.regions || {}).find(([, r]) => (r.exe || '').toUpperCase() === disc.exeName);
    disc.region = matchedRegion ? matchedRegion[0] : 'UNKNOWN';
    const matchedBuild = detectBuildVariant(config, disc, resourceToc.resLba, entries.length);

    const texCfg = config.textures || {};
    const [pgStart, pgEnd] = texCfg.tpage_range || [8, 15];
    const handedness = texCfg.coordinate_handedness || [1, -1, -1];
    const tpageU16 = new Map();
    const tpageRaw = new Map();
    const tpage4bit = new Map();
    const texCache = new Map();
    const s3dRawCache = new Map();
    const s3dCache = new Map();
    const m3aCache = new Map();
    const m3aPending = new Map();
    const vctCache = new Map();
    const actionScriptsCache = new Map();
    const wecCache = new Map();
    const strProber = createStrProber(disc, {
      form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
      video_fps: config.ui_and_video?.video_fps ?? 15,
    });
    const xaScanner = createCachedXaScanner(disc, config.audio?.xa || {});
    const spriteAtlasCache = new Map();
    const timCanvasCache = new Map();
    let bsListCache = null;
    let disposed = false;

    const assertActive = () => {
      if (disposed) throw new Error(`[${psxWarthogParser.id}] Session has been disposed.`);
    };
    const readEntry = async (entry) => {
      assertActive();
      return disc.readUserData(entry.absLba, entry.size);
    };
    const findBySuffix = (s) => {
      const upper = String(s || '').toUpperCase();
      return entries.filter((e) => e.path.toUpperCase().endsWith(upper));
    };
    const resolveEntry = (dir, filename) => {
      const norm = normalizeDiscPath(filename);
      if (!norm) return null;
      if (norm.includes('\\')) return byPath.get(norm) || null;
      if (dir) {
        const direct = byPath.get(joinDiscPath(dir, norm));
        if (direct) return direct;
      }
      return entries.find((e) => e.name.toUpperCase() === norm) || null;
    };

    const expectedTpageBytes = texCfg.tpage_bytes ?? 32768;
    const tpageRefs = [];
    for (let pg = pgStart; pg <= pgEnd; pg++) {
      const rec = resolveEntry(texCfg.tpage_dir, `TPAGE${String(pg).padStart(3, '0')}.RAW`);
      if (rec) tpageRefs.push([pg, rec]);
    }
    const tpageData = await Promise.all(
      tpageRefs.map(async ([pg, rec]) => [pg, await readEntry(rec)])
    );
    for (const [pg, raw] of tpageData) {
      if (raw.length !== expectedTpageBytes) continue;
      tpageRaw.set(pg, raw);
      tpageU16.set(pg, new Uint16Array(raw.buffer, raw.byteOffset, raw.length / 2));
    }

    const getTpage4bit = (pg) => {
      if (tpage4bit.has(pg)) return tpage4bit.get(pg);
      const raw = tpageRaw.get(pg);
      if (!raw) return null;
      const idx = new Uint8Array(256 * 256);
      for (let i = 0; i < raw.length; i++) {
        const b = raw[i];
        idx[i * 2] = b & 0x0F;
        idx[i * 2 + 1] = (b >> 4) & 0x0F;
      }
      tpage4bit.set(pg, idx);
      tpageRaw.delete(pg);
      return idx;
    };

    const s3dEntries = new Map();
    findBySuffix('.S3D').forEach((e) => s3dEntries.set(e.name.replace(/\.S3D$/i, '').toUpperCase(), e));
    const wecEntries = findBySuffix('.WEC');
    const noPortalFiles = new Set((config.levels?.no_portal_files || []).map((f) => String(f || '').toUpperCase()));
    const m3dChunks = [];
    const embeddedM3aCache = new Map();
    const normalizeM3ATracks = (actorInfo, modelKey) => {
      if (actorInfo.m3a_tracks === undefined) return actorInfo;
      if (!Array.isArray(actorInfo.m3a_tracks)) {
        throw new TypeError(`Configured M3A tracks for ${modelKey} must be an array.`);
      }
      const ids = new Set();
      const tracks = actorInfo.m3a_tracks.map((track, index) => {
        if (!track || typeof track !== 'object' || Array.isArray(track)
          || typeof track.id !== 'string' || !track.id.trim()
          || typeof track.file !== 'string' || !track.file.trim()
          || (track.label !== undefined && (typeof track.label !== 'string' || !track.label.trim()))) {
          throw new TypeError(`Configured M3A track ${index} for ${modelKey} requires id, file, and an optional label.`);
        }
        if (ids.has(track.id)) {
          throw new Error(`Duplicate configured M3A track id for ${modelKey}: ${track.id}.`);
        }
        ids.add(track.id);
        return { id: track.id, label: track.label || track.id, file: track.file };
      });
      return { ...actorInfo, m3a_tracks: tracks };
    };
    const packedS3DEntries = new Map();
    const containerTailCache = new Map();
    const m3dContainers = config.models?.m3d_containers || [];
    const m3dContainerRecs = m3dContainers
      .map((pack) => byPath.get(normalizeDiscPath(pack)))
      .filter(Boolean);
    const m3dContainerBuffers = await mapLimit(m3dContainerRecs, 6, (rec) => readEntry(rec));
    for (let ci = 0; ci < m3dContainerRecs.length; ci++) {
      const rec = m3dContainerRecs[ci];
      const stem = rec.name.replace(/\.BIN$/i, '').toUpperCase();
      const up = unpackConcat(m3dContainerBuffers[ci], config.containers?.concat, config.m3a, config.models);
      if (up.tail && up.tail.length > 0) {
        containerTailCache.set(normalizeDiscPath(rec.path), {
          path: rec.path,
          name: rec.name,
          tailOffset: up.tailOffset,
          tail: up.tail,
        });
      }
      const embeddedM3as = [];
      up.chunks.forEach((chunk, sourceIndex) => {
        if (chunk.type === 'S3D') {
          const id = `${stem}/${sourceIndex}`;
          if (!packedS3DEntries.has(id)) {
            packedS3DEntries.set(id, { id, parentPath: rec.path, parentName: rec.name, ordinal: sourceIndex, data: chunk.data });
          }
          return;
        }
        if (chunk.type !== 'M3A') return;
        const key = `${stem}_${String(sourceIndex).padStart(3, '0')}.M3A`;
        const parsed = parseM3A(chunk.data, config.m3a);
        if (!parsed) throw new Error(`Invalid embedded M3A chunk in ${rec.name} at index ${sourceIndex}.`);
        embeddedM3aCache.set(key, parsed);
        embeddedM3as.push({ key, parsed });
      });
      let modelIndex = 0;
      up.chunks.filter((c) => c.type === 'M3D').forEach((c) => {
        const key = `${stem}_${String(modelIndex++).padStart(3, '0')}`;
        let actorInfo = normalizeM3ATracks({ ...(config.models?.actors?.[key] || {}) }, key);
        if (!actorInfo.eyes_m3a) {
          const matches = embeddedM3as.filter((m3a) => m3aMatchesM3D(c.data, m3a.parsed, config.models?.m3d));
          if (matches.length > 1) {
            throw new Error(`Ambiguous embedded M3A match for ${key}: ${matches.map((m3a) => m3a.key).join(', ')}.`);
          }
          if (matches.length === 1) actorInfo.eyes_m3a = matches[0].key;
        }
        m3dChunks.push({ key, label: actorInfo.label || key, actorInfo, data: c.data });
      });
    }
    const standaloneM3dFiles = matchedBuild?.config?.models?.m3d_files
      ?? config.models?.m3d_files
      ?? [];
    if (!Array.isArray(standaloneM3dFiles)) {
      throw new TypeError(`Configured m3d_files for build ${matchedBuild.id} must be an array.`);
    }
    const standaloneTargets = standaloneM3dFiles.map((modelFile) => {
      if (!modelFile || typeof modelFile !== 'object' || typeof modelFile.path !== 'string' || !modelFile.path.trim()) {
        throw new TypeError(`Configured m3d_files for build ${matchedBuild.id} must contain resource paths.`);
      }
      const rec = byPath.get(normalizeDiscPath(modelFile.path));
      if (!rec) throw new Error(`Configured M3D resource not found for build ${matchedBuild.id}: ${modelFile.path}.`);
      const key = String(modelFile.key || rec.name.replace(/\.M3D$/i, ''));
      if (m3dChunks.some((item) => item.key === key)) {
        throw new Error(`Duplicate configured M3D key for build ${matchedBuild.id}: ${key}.`);
      }
      return { modelFile, rec, key };
    });
    const standaloneBuffers = await mapLimit(standaloneTargets, 6, (t) => readEntry(t.rec));
    const magic = config.models?.m3d?.magic || '.M3D';
    for (let i = 0; i < standaloneTargets.length; i++) {
      const { modelFile, key } = standaloneTargets[i];
      const data = standaloneBuffers[i];
      if (data.length < 32 || String.fromCharCode(...data.subarray(0, 4)) !== magic) {
        throw new Error(`Configured M3D resource has an invalid ${magic} header: ${modelFile.path}.`);
      }
      const actorInfo = normalizeM3ATracks({
        ...(config.models?.actors?.[key] || {}),
        ...(modelFile.actor_info || {}),
      }, key);
      m3dChunks.push({ key, label: actorInfo.label || key, actorInfo, data, sourcePath: modelFile.path });
    }

    const vctTargets = [];
    const seenVct = new Set();
    for (const item of m3dChunks) {
      const filename = item.actorInfo?.vct?.toUpperCase();
      if (!filename || seenVct.has(filename)) continue;
      seenVct.add(filename);
      const rec = resolveEntry(config.models?.vct_dir, filename);
      if (!rec) throw new Error(`Configured VCT resource not found: ${filename}.`);
      vctTargets.push({ filename, rec });
    }
    const vctBuffers = await mapLimit(vctTargets, 6, (v) => readEntry(v.rec));
    for (let i = 0; i < vctTargets.length; i++) {
      const { filename } = vctTargets[i];
      const parsed = parseVCT(vctBuffers[i], config.models?.vct);
      if (!parsed) throw new Error(`Invalid VCT resource: ${filename}.`);
      vctCache.set(filename, parsed);
    }

    const transparentIndexZeroCluts = new Set();
    const transparentIndexZeroConfig = config.textures?.transparent_index_zero_cluts ?? [];
    if (!Array.isArray(transparentIndexZeroConfig)) {
      throw new TypeError('textures.transparent_index_zero_cluts must be an array.');
    }
    for (const entry of transparentIndexZeroConfig) {
      const tpage = entry?.tpage;
      const clut = Number(entry?.clut);
      if (!Number.isInteger(tpage) || tpage < 0 || tpage > 31 || !Number.isInteger(clut) || clut < 0 || clut > 0xFFFF) {
        throw new TypeError('Each transparent_index_zero_cluts entry needs a valid tpage and CLUT word.');
      }
      transparentIndexZeroCluts.add(`${tpage}:${clut}`);
    }

    const getTextureCanvas = (pg, clutWord) => {
      assertActive();
      const key = `${pg}_${clutWord}`;
      if (texCache.has(key)) return texCache.get(key);
      const idxs = getTpage4bit(pg);
      const clutYWrapFallback = Boolean(matchedBuild?.config?.textures?.clut_y_wrap_fallback ?? texCfg.clut_y_wrap_fallback);
      const pal = decodeClutRgba(tpageU16, clutWord, transparentIndexZeroCluts.has(`${pg}:${clutWord}`), clutYWrapFallback);
      if (!idxs || !pal) return null;
      const c = document.createElement('canvas');
      c.width = 256;
      c.height = 256;
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(256, 256);
      if (IS_LITTLE_ENDIAN) {
        const u32 = new Uint32Array(img.data.buffer);
        const pal32 = new Uint32Array(16);
        for (let ci = 0; ci < 16; ci++) {
          const pi = ci * 4;
          pal32[ci] = (pal[pi] | (pal[pi + 1] << 8) | (pal[pi + 2] << 16) | (pal[pi + 3] << 24)) >>> 0;
        }
        for (let i = 0; i < 65536; i++) {
          u32[i] = pal32[idxs[i]];
        }
      } else {
        const d = img.data;
        for (let i = 0; i < 65536; i++) {
          const pi = idxs[i] * 4;
          const di = i * 4;
          d[di] = pal[pi];
          d[di + 1] = pal[pi + 1];
          d[di + 2] = pal[pi + 2];
          d[di + 3] = pal[pi + 3];
        }
      }
      ctx.putImageData(img, 0, 0);
      texCache.set(key, c);
      return c;
    };

    const getS3D = async (name) => {
      assertActive();
      const k = String(name || '').toUpperCase();
      if (s3dCache.has(k)) return s3dCache.get(k);
      const e = s3dEntries.get(k);
      let parsed = null;
      if (e) {
        const raw = s3dRawCache.get(k) || await readEntry(e);
        parsed = parseS3DGeometry(raw, config.models?.s3d, handedness);
      } else {
        const packed = packedS3DEntries.get(k);
        if (packed) parsed = parseS3DGeometry(packed.data, config.models?.s3d, handedness);
      }
      s3dCache.set(k, parsed);
      return parsed;
    };

    const getM3A = async (filename) => {
      assertActive();
      if (!filename) return null;
      const k = String(filename).toUpperCase();
      if (m3aCache.has(k)) return m3aCache.get(k);
      if (m3aPending.has(k)) return m3aPending.get(k);
      const p = (async () => {
        const rec = resolveEntry(config.m3a?.dir, k);
        const parsed = rec ? parseM3A(await readEntry(rec), config.m3a) : (embeddedM3aCache.get(k) || null);
        m3aCache.set(k, parsed);
        m3aPending.delete(k);
        return parsed;
      })();
      m3aPending.set(k, p);
      return p;
    };
    const m3dValidationCfg = {
      ...config.models?.m3d,
      ...matchedBuild?.config?.models?.m3d,
    };
    const m3aPrefetchNames = new Set();
    for (const item of m3dChunks) {
      if (item.sourcePath && !item.actorInfo?.m3a_tracks?.length) {
        const sourceName = String(item.sourcePath).split(/[\\/]/).pop();
        const sibling = resolveEntry(config.m3a?.dir, sourceName.replace(/\.[^.]+$/, '.M3A'));
        if (sibling) m3aPrefetchNames.add(sibling.name);
      }
      for (const track of item.actorInfo?.m3a_tracks || []) {
        if (track?.file) m3aPrefetchNames.add(track.file);
      }
    }
    if (m3aPrefetchNames.size > 1) {
      await mapLimit([...m3aPrefetchNames], 6, (fn) => getM3A(fn));
    }
    for (const item of m3dChunks) {
      if (!item.sourcePath || item.actorInfo?.m3a_tracks?.length) continue;
      const sourceName = String(item.sourcePath).split(/[\\/]/).pop();
      const siblingName = sourceName.replace(/\.[^.]+$/, '.M3A');
      const sibling = resolveEntry(config.m3a?.dir, siblingName);
      if (!sibling) continue;
      const siblingKey = String(sibling.name).split(/[\\/]/).pop().toUpperCase();
      const facialTracks = [item.actorInfo?.eyes_m3a, item.actorInfo?.mouth_m3a]
        .filter(Boolean)
        .map((filename) => String(filename).split(/[\\/]/).pop().toUpperCase());
      if (facialTracks.includes(siblingKey)) continue;
      const parsed = await getM3A(sibling.name);
      const track = inferSiblingM3ATrack(item.sourcePath, sibling.path, item.data, parsed, m3dValidationCfg);
      if (track) {
        item.actorInfo = normalizeM3ATracks({ ...item.actorInfo, m3a_tracks: [track] }, item.key);
      }
    }
    for (const item of m3dChunks) {
      for (const track of item.actorInfo?.m3a_tracks || []) {
        const parsed = await getM3A(track.file);
        if (!parsed) {
          throw new Error(`Configured M3A track not found or invalid for ${item.key}: ${track.file}.`);
        }
        if (!m3aMatchesM3D(item.data, parsed, m3dValidationCfg)) {
          throw new Error(`Configured M3A track ${track.file} does not match model ${item.key}.`);
        }
      }
    }

    let overlayFloorTable = null;
    const baseFloorCfg = config.levels?.overlay_floor_table;
    const regionFloorCfg = matchedBuild?.config?.overlay_floor_table || matchedBuild?.config?.levels?.overlay_floor_table || matchedRegion?.[1]?.overlay_floor_table;
    const overlayVma = matchedBuild?.config?.overlay_load_vma || matchedRegion?.[1]?.overlay_load_vma;
    if (baseFloorCfg && regionFloorCfg && overlayVma && baseFloorCfg.overlay) {
      const ovlRec = resolveEntry('', baseFloorCfg.overlay);
      if (ovlRec) {
        overlayFloorTable = parseOverlayFloorTable(await readEntry(ovlRec), regionFloorCfg, baseFloorCfg, overlayVma);
      }
    }

    const getWec = async (entry) => {
      assertActive();
      if (wecCache.has(entry.name)) return wecCache.get(entry.name);
      const isNoPortal = noPortalFiles.has(entry.name.toUpperCase());
      const parsed = parseWecLevel(
        await readEntry(entry),
        entry.name.replace(/\.WEC$/i, ''),
        isNoPortal,
        config.levels,
        handedness,
        overlayFloorTable,
      );
      if (parsed) wecCache.set(entry.name, parsed);
      return parsed;
    };

    const s3dGeomSig = (bytes) => {
      if (!bytes || bytes.length < 28 || bytes[0] !== 0x2E || bytes[1] !== 0x53 || bytes[2] !== 0x33 || bytes[3] !== 0x44) return null;
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const voff = dv.getUint32(4, true);
      if (voff + 8 > bytes.length) return null;
      const nv = dv.getUint16(voff + 4, true);
      const end = voff + 8 + nv * 8;
      if (end > bytes.length) return null;
      let h = 2166136261 >>> 0;
      for (let i = voff + 8; i < end; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
      return `${nv}:${h.toString(16)}`;
    };
    const byteHash = (bytes) => {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
      return `${bytes.length}:${h.toString(16)}`;
    };
    const standaloneSigs = new Map();
    const s3dPairs = [...s3dEntries.entries()];
    const s3dBytesList = await mapLimit(s3dPairs, 12, ([, sRec]) => readEntry(sRec));
    for (let i = 0; i < s3dPairs.length; i++) {
      const [sName] = s3dPairs[i];
      const buf = s3dBytesList[i];
      s3dRawCache.set(sName, buf);
      const sig = s3dGeomSig(buf);
      if (sig && !standaloneSigs.has(sig)) standaloneSigs.set(sig, sName);
    }
    const seenPackedHashes = new Map();
    const sortedPackedRaw = [...packedS3DEntries.values()]
      .sort((a, b) => a.parentName.localeCompare(b.parentName) || a.ordinal - b.ordinal);
    for (const p of sortedPackedRaw) {
      const bh = byteHash(p.data);
      const gs = s3dGeomSig(p.data);
      if (seenPackedHashes.has(bh)) {
        p.duplicateOf = seenPackedHashes.get(bh);
      } else {
        seenPackedHashes.set(bh, p.id);
        if (gs && standaloneSigs.has(gs)) p.duplicateOf = standaloneSigs.get(gs);
        else p.duplicateOf = null;
      }
    }

    const usedS3D = new Set();
    const wecParsedList = await mapLimit(wecEntries, 6, (we) => getWec(we));
    for (const parsed of wecParsedList) {
      if (parsed) {
        for (const r of parsed.rooms) {
          if (r.shell) usedS3D.add(r.shell.toUpperCase());
          for (const p of r.props) if (p.name) usedS3D.add(p.name.toUpperCase());
        }
      }
    }
    const unusedS3D = [...s3dEntries.keys()].filter((k) => !usedS3D.has(k)).sort();
    const sortedS3D = [...s3dEntries.keys()].sort();
    const sortedPackedS3D = sortedPackedRaw
      .map((p) => ({
        id: p.id,
        parentName: p.parentName,
        parentPath: p.parentPath,
        ordinal: p.ordinal,
        bytes: p.data.length,
        duplicateOf: p.duplicateOf || null,
      }));
    const xadEntries = findBySuffix('.XAD');
    const sortedWEC = [...wecEntries].sort((a, b) => {
      const na = a.name.match(/LEVEL(\d+)/i);
      const nb = b.name.match(/LEVEL(\d+)/i);
      if (na && nb) return +na[1] - +nb[1];
      return na ? -1 : (nb ? 1 : a.name.localeCompare(b.name));
    });
    const listSfxBanks = () => findBySuffix('.SGD').map((sgd) => ({
      name: sgd.name.replace(/\.SGD$/i, ''),
      sgd,
      smp: byPath.get(normalizeDiscPath(sgd.path.replace(/\.SGD$/i, '.SMP'))),
    })).filter((b) => b.smp);

    const listResources = () => {
      assertActive();
      return entries.map((e) => ({ path: e.path, name: e.name, absLba: e.absLba, size: e.size }));
    };

    const readResource = async (relPath) => {
      assertActive();
      const rec = byPath.get(normalizeDiscPath(relPath));
      if (!rec) return null;
      return readEntry(rec);
    };

    const listXadTables = () => {
      assertActive();
      return xadEntries.map((x) => ({ name: x.name, path: x.path, size: x.size }));
    };

    const getXadTable = async (relPathOrName) => {
      assertActive();
      const target = String(relPathOrName || '');
      const rec = byPath.get(normalizeDiscPath(target))
        || xadEntries.find((x) => x.name.toUpperCase() === target.toUpperCase());
      if (!rec) return null;
      const parsed = parseXadTable(await readEntry(rec), config.audio?.xad);
      return parsed ? { path: rec.path, name: rec.name, ...parsed } : null;
    };

    const inspectContainerTail = async (relPath, opts = {}) => {
      assertActive();
      const norm = normalizeDiscPath(relPath);
      let cached = containerTailCache.get(norm);
      if (!cached) {
        const rec = byPath.get(norm);
        if (!rec) return null;
        const up = unpackConcat(await readEntry(rec), config.containers?.concat, config.m3a, config.models);
        if (!up.tail || !up.tail.length) return null;
        cached = { path: rec.path, name: rec.name, tailOffset: up.tailOffset, tail: up.tail };
        containerTailCache.set(norm, cached);
      }
      const parsed = parseContainerTail(cached.tail, {
        levelsCfg: config.levels,
        handedness,
        levelName: opts.levelName || `${cached.name.replace(/\.BIN$/i, '')}_TAIL`,
        parseFirstLevel: Boolean(opts.parseFirstLevel),
      });
      return parsed ? { path: cached.path, name: cached.name, tailOffset: cached.tailOffset, ...parsed } : null;
    };

    const listAssets = () => {
      assertActive();
      return {
        s3d: [...sortedS3D],
        packedS3D: sortedPackedS3D.map((p) => ({ ...p })),
        unusedS3D: [...unusedS3D],
        m3d: m3dChunks.map((m) => ({
          key: m.key,
          label: m.label,
          vct: m.actorInfo?.vct || null,
          eyesM3a: m.actorInfo?.eyes_m3a || null,
          mouthM3a: m.actorInfo?.mouth_m3a || null,
        })),
        wec: sortedWEC.map((w) => ({ name: w.name, path: w.path, size: w.size })),
        sfxBanks: listSfxBanks().map((b) => ({ name: b.name, sgdPath: b.sgd.path, smpPath: b.smp.path })),
        xads: listXadTables(),
        tims: findBySuffix('.TIM').map((t) => ({ name: t.name, path: t.path, size: t.size })),
        timContainers: [...(config.ui_and_video?.tim_containers || [])],
        embeddedTims: Array.isArray(config.ui_and_video?.embedded_tims)
          ? config.ui_and_video.embedded_tims.map((e) => ({ path: e.path, offset: e.offset, name: e.name || null }))
          : [],
        raws: findBySuffix('.RAW').map((r) => ({ name: r.name, path: r.path, size: r.size })),
        sprites: Object.entries(config.sprites?.atlases || {}).map(([key, a]) => ({ key, bot: a.bot, inf: a.inf })),
        xaPath: config.audio?.xa?.path || null,
        videos: [...(config.ui_and_video?.videos || [])],
        bsContainers: [...(config.ui_and_video?.bs_containers || [])],
        bsFiles: [...(config.ui_and_video?.bs_files || [])],
        demoInput: config.ui_and_video?.demo_input?.path || null,
      };
    };

    const listVideos = async () => {
      assertActive();
      const uiCfg = config.ui_and_video || {};
      const videoCfg = {
        form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
        video_fps: uiCfg.video_fps ?? 15,
      };
      const configured = Array.isArray(uiCfg.videos) ? uiCfg.videos : [];
      const seen = new Set();
      const candidates = [];
      for (const p of configured) {
        const rec = byPath.get(normalizeDiscPath(p));
        if (rec && !seen.has(rec.path)) {
          seen.add(rec.path);
          candidates.push(rec);
        }
      }
      for (const rec of findBySuffix('.STR')) {
        if (!seen.has(rec.path)) {
          seen.add(rec.path);
          candidates.push(rec);
        }
      }
      const probed = await mapLimit(candidates, 6, (rec) => strProber.probe(rec, { full: false, cfg: videoCfg }));
      return probed.filter(Boolean);
    };

    const decodeVideoFirstFrame = async (video) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizeDiscPath(key));
      if (!rec) return null;
      const uiCfg = config.ui_and_video || {};
      const videoCfg = {
        form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
        video_fps: uiCfg.video_fps ?? 15,
      };
      const decoded = await decodeStrFirstFrameToRgba(disc, rec, videoCfg);
      if (!decoded) return null;
      const meta = await strProber.probe(rec, { full: false, cfg: videoCfg });
      return {
        ...decoded,
        totalFrames: meta?.frameCount || 1,
        fps: meta?.fps || 15,
        canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height),
      };
    };

    const decodeVideoFrame = async (video, frameIdx = 0) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizeDiscPath(key));
      if (!rec) return null;
      const uiCfg = config.ui_and_video || {};
      const videoCfg = {
        form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
        video_fps: uiCfg.video_fps ?? 15,
      };
      const probed = await strProber.probe(rec, { full: true, cfg: videoCfg });
      if (!probed) return null;
      const decoded = await decodeStrFrameToRgba(disc, probed, frameIdx, videoCfg);
      if (!decoded) return null;
      return {
        ...decoded,
        canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height),
      };
    };

    const readVideoFrameBytes = async (video, frameIdx = 0) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizeDiscPath(key));
      if (!rec) return null;
      const probed = await strProber.probe(rec, { full: true });
      if (!probed || !probed.frames.length) return null;
      const bs = await readStrFrameBitstream(disc, probed, frameIdx);
      if (!bs) return null;
      return {
        ...bs,
        totalFrames: probed.frameCount,
        fps: probed.fps,
      };
    };

    const readVideoAudioRaw = async (video) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizeDiscPath(key));
      if (!rec) return null;
      const probed = await strProber.probe(rec, { full: true });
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
    };

    const readVideoAudioChunk = async (video, relSec = 0, count = 128, opts = {}) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizeDiscPath(key));
      if (!rec) return null;
      const uiCfg = config.ui_and_video || {};
      const videoCfg = {
        form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
        video_fps: uiCfg.video_fps ?? 15,
      };
      if (opts?.filterCh !== undefined && opts?.filterCh !== null) {
        videoCfg.audio_channel = opts.filterCh;
      }
      const probed = await strProber.probe(rec, { full: true, cfg: videoCfg });
      if (!probed || probed.audioSectors <= 0) return null;
      return readStrAudioChunkRaw(disc, probed, relSec, count, videoCfg);
    };

    const decodeVideoAudioToWavBlob = async (video, opts = {}) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizeDiscPath(key));
      if (!rec) return null;
      const uiCfg = config.ui_and_video || {};
      const videoCfg = {
        form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
        video_fps: uiCfg.video_fps ?? 15,
      };
      if (opts?.filterCh !== undefined && opts?.filterCh !== null) {
        videoCfg.audio_channel = opts.filterCh;
      }
      const probed = await strProber.probe(rec, { full: true, cfg: videoCfg });
      if (!probed || probed.audioSectors <= 0) return null;
      return decodeStrAudioToWavBlob(disc, probed, videoCfg);
    };

    const listBsScreens = async () => {
      assertActive();
      if (bsListCache) return bsListCache;
      const uiCfg = config.ui_and_video || {};
      const screens = [];
      const seenPaths = new Set();

      const addStandalone = async (rec) => {
        if (!rec || seenPaths.has(rec.path)) return;
        const data = await readEntry(rec);
        const hdr = parseBsHeader(data, 0);
        if (!hdr) return;
        seenPaths.add(rec.path);
        screens.push({
          key: rec.name.replace(/\.BS$/i, ''),
          name: rec.name,
          path: rec.path,
          meta: `BS v${hdr.version} · q=${hdr.qscale} · ${Math.round(data.length / 1024)} KB`,
          qscale: hdr.qscale,
          version: hdr.version,
          size: data.length,
          _bytes: data,
        });
      };

      for (const rel of (uiCfg.bs_files || [])) {
        await addStandalone(byPath.get(normalizeDiscPath(rel)));
      }
      for (const rec of findBySuffix('.BS')) {
        await addStandalone(rec);
      }
      for (const packPath of (uiCfg.bs_containers || [])) {
        const rec = byPath.get(normalizeDiscPath(packPath));
        if (!rec) continue;
        const stem = rec.name.replace(/\.BIN$/i, '');
        const up = unpackConcat(await readEntry(rec), config.containers?.concat, config.m3a, config.models);
        const bsChunks = up.chunks.filter((c) => c.type === 'BS');
        bsChunks.forEach((c, idx) => {
          const hdr = parseBsHeader(c.data, 0);
          const name = `${stem}_${String(idx).padStart(3, '0')}.BS`;
          screens.push({
            key: `${stem}_${String(idx).padStart(3, '0')}`,
            name,
            path: `${rec.path}#${idx}`,
            meta: hdr ? `BS v${hdr.version} · q=${hdr.qscale} · ${Math.round(c.data.length / 1024)} KB` : 'BS',
            qscale: hdr?.qscale ?? 0,
            version: hdr?.version ?? 2,
            size: c.data.length,
            _bytes: c.data,
          });
        });
      }
      bsListCache = screens;
      return screens;
    };

    const decodeBsScreen = async (screen) => {
      assertActive();
      const target = screen?._bytes
        ? screen
        : (await listBsScreens()).find((s) => s.path === screen?.path || s.name === screen?.name || s.key === screen?.key);
      if (!target?._bytes) return null;
      const candidates = Array.isArray(config.ui_and_video?.bs_candidates) && config.ui_and_video.bs_candidates.length
        ? config.ui_and_video.bs_candidates
        : undefined;
      const decoded = probeAndDecodeBs(target._bytes, candidates);
      if (!decoded) return null;
      return {
        ...decoded,
        canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height),
      };
    };

    const listDemoInputs = async () => {
      assertActive();
      const uiCfg = config.ui_and_video || {};
      const out = [];
      const specs = Array.isArray(uiCfg.demo_inputs)
        ? uiCfg.demo_inputs
        : (uiCfg.demo_input?.path ? [uiCfg.demo_input] : []);
      for (const spec of specs) {
        const rec = byPath.get(normalizeDiscPath(spec.path));
        if (!rec) continue;
        out.push({
          path: rec.path,
          name: rec.name,
          size: rec.size,
          frameBytes: spec.frame_bytes ?? 6,
          fields: Array.isArray(spec.fields) ? [...spec.fields] : undefined,
        });
      }
      return out;
    };

    const loadDemoInput = async (entry) => {
      assertActive();
      const uiCfg = config.ui_and_video || {};
      const targetPath = typeof entry === 'string' ? entry : (entry?.path || uiCfg.demo_input?.path);
      if (!targetPath) return null;
      const rec = byPath.get(normalizeDiscPath(targetPath));
      if (!rec) return null;
      const rawBytes = await readEntry(rec);
      const parsed = parseDemoInput(rawBytes, {
        frame_bytes: entry?.frameBytes ?? entry?.frame_bytes ?? uiCfg.demo_input?.frame_bytes ?? 6,
        fields: entry?.fields ?? uiCfg.demo_input?.fields,
      });
      return {
        path: rec.path,
        name: rec.name,
        ...parsed,
        rawBytes,
        formatButtons: formatPsxButtons,
      };
    };

    const dispose = () => {
      disposed = true;
      tpageU16.clear();
      tpageRaw.clear();
      tpage4bit.clear();
      texCache.clear();
      s3dRawCache.clear();
      s3dCache.clear();
      packedS3DEntries.clear();
      containerTailCache.clear();
      m3aCache.clear();
      m3aPending.clear();
      vctCache.clear();
      actionScriptsCache.clear();
      wecCache.clear();
      strProber.clear();
      xaScanner.clear();
      spriteAtlasCache.clear();
      timCanvasCache.clear();
      bsListCache = null;
    };

    const decodeRawAsset = async (raw) => {
      if (timCanvasCache.has(`raw:${raw.path}`)) return timCanvasCache.get(`raw:${raw.path}`);
      const pageMatch = raw.name.match(/^TPAGE(\d+)\.RAW$/i);
      const page = pageMatch ? Number(pageMatch[1]) : -1;
      const clutBank = texCfg.tpage_clut_bank ?? 15;
      const b = (page >= 0 && tpageRaw.get(page)) || await readEntry(raw);
      if (!b || b.length !== expectedTpageBytes) return null;
      let res = null;
      if (page >= 0 && page !== clutBank) {
        const indexedCanvas = decodeRawIndexedToCanvas(b);
        if (indexedCanvas) {
          const verifiedPage = tpageU16.has(page);
          res = {
            kind: 'raw',
            name: `${raw.name} indices`,
            meta: verifiedPage
              ? '256×256 4-bit indices; model CLUTs are shown on textured assets'
              : '256×256 4-bit index candidate; palette/page mapping unverified',
            canvas: indexedCanvas,
          };
        }
      } else if (page === clutBank) {
        const [w, h] = texCfg.vram_halfwords_wh || [64, 256];
        res = {
          kind: 'raw',
          name: `${raw.name} VRAM`,
          meta: `${w}×${h} BGR555 CLUT bank`,
          canvas: decodeRawToCanvas(b, w, h),
        };
      }
      timCanvasCache.set(`raw:${raw.path}`, res);
      return res;
    };

    const decodeStandaloneTimAsset = async (t) => {
      if (timCanvasCache.has(`tim:${t.path}`)) return timCanvasCache.get(`tim:${t.path}`);
      const res = decodeTimToCanvas(await readEntry(t));
      const item = res?.canvas
        ? {
            kind: 'tim',
            name: t.name,
            meta: `${res.width}×${res.height} pmode=${res.pmode}`,
            clutCount: res.clutCount || 1,
            clutIndex: res.clutIndex || 0,
            renderClut: res.renderClut || null,
            canvas: res.canvas,
          }
        : null;
      timCanvasCache.set(`tim:${t.path}`, item);
      return item;
    };

    const decodeSpriteAtlasAsset = async (atlasKey, aCfg) => {
      let res = spriteAtlasCache.get(atlasKey);
      if (!res) {
        const br = byPath.get(normalizeDiscPath(aCfg.bot));
        const ir = byPath.get(normalizeDiscPath(aCfg.inf));
        if (!br || !ir) return null;
        const [botBytes, infBytes] = await Promise.all([readEntry(br), readEntry(ir)]);
        res = decodeBotInfAtlas(botBytes, infBytes, { ...aCfg, entry_bytes: config.sprites?.entry_bytes ?? 16 });
        spriteAtlasCache.set(atlasKey, res);
      }
      const spriteAnim = res.frames?.length > 1
        ? buildSpriteSheetAnimation({ ...res, id: atlasKey }, config.sprites?.animations?.[atlasKey] || null)
        : null;
      return {
        kind: 'sprite',
        name: atlasKey,
        meta: `${res.count} sprites (${res.width}×${res.height})`,
        canvas: res.canvas,
        wide: true,
        ...(spriteAnim ? { spriteAnim } : {}),
      };
    };

    const listUnifiedAssets = async () => {
      assertActive();
      const assets = [];
      for (const name of sortedS3D) {
        const unreferenced = !usedS3D.has(name);
        assets.push({
          id: `s3d:${name}`,
          kind: 'model3d',
          format: 'S3D',
          source: 'Resources',
          name,
          meta: unreferenced ? 'Not referenced in available .WEC files' : 'Referenced by .WEC',
          badge: unreferenced ? 'NO WEC REF' : '.S3D',
          warn: false,
          role: 'play',
          ref: name,
        });
      }
      for (const p of sortedPackedS3D) {
        if (p.duplicateOf) continue;
        assets.push({
          id: `s3d:${p.id}`,
          kind: 'model3d',
          format: 'S3D',
          source: p.parentName,
          name: p.id,
          meta: `Packed S3D member (${p.parentName} #${p.ordinal})`,
          badge: 'PACKED',
          warn: false,
          role: 'play',
          ref: p.id,
        });
      }
      for (const x of xadEntries) {
        assets.push({
          id: `xad:${x.path}`,
          kind: 'script',
          format: 'XAD',
          source: 'Resources',
          name: x.name,
          meta: `XA metadata table (${x.size} B)`,
          badge: '.XAD',
          role: 'play',
          ref: { name: x.name, path: x.path, size: x.size },
        });
      }
      for (const m of m3dChunks) {
        const m3aTrackCount = Number(Boolean(m.actorInfo?.eyes_m3a))
          + Number(Boolean(m.actorInfo?.mouth_m3a))
          + (m.actorInfo?.m3a_tracks?.length || 0);
        const hasM3A = m3aTrackCount > 0;
        assets.push({
          id: `m3d:${m.key || m.label}`,
          kind: 'anim3d',
          format: hasM3A ? 'M3A' : 'M3D',
          source: 'Resources',
          name: m.label || m.key,
          meta: hasM3A
            ? `M3D with ${m3aTrackCount} M3A material track${m3aTrackCount === 1 ? '' : 's'}`
            : 'M3D mesh',
          badge: hasM3A ? '.M3D/A' : '.M3D',
          role: 'play',
          ref: { key: m.key, label: m.label, actorInfo: m.actorInfo },
        });
      }
      for (const w of sortedWEC) {
        assets.push({
          id: `wec:${w.name}`,
          kind: 'level',
          format: 'WEC',
          source: 'Resources',
          name: w.name.replace(/\.WEC$/i, ''),
          meta: 'Level container',
          badge: '.WEC',
          role: 'play',
          ref: { name: w.name, path: w.path, size: w.size },
        });
      }
      for (const b of listSfxBanks()) {
        assets.push({
          id: `sfx:${b.name}`,
          kind: 'audio',
          format: 'ADPCM',
          source: 'Resources',
          name: b.name,
          meta: 'SPU ADPCM bank',
          badge: '.SGD',
          role: 'play',
          ref: { name: b.name, sgdPath: b.sgd.path, smpPath: b.smp.path },
        });
      }
      for (const t of findBySuffix('.TIM')) {
        assets.push({
          id: `img:${t.name}:tim`,
          kind: 'image',
          format: 'TIM',
          source: 'Resources',
          name: t.name,
          meta: `${t.size} B`,
          badge: 'TIM',
          role: 'play',
          ref: { name: t.name, path: t.path, size: t.size },
          getThumbnail: async () => await decodeStandaloneTimAsset(t),
        });
      }
      for (const pk of (config.ui_and_video?.tim_containers || [])) {
        const rec = byPath.get(normalizeDiscPath(pk));
        if (!rec) continue;
        assets.push({
          id: `img:${rec.name}:timpack`,
          kind: 'image',
          format: 'TIM',
          source: 'Resources',
          name: rec.name,
          meta: `TIM container (${Math.round(rec.size / 1024)} KB)`,
          badge: 'TIM',
          role: 'play',
          ref: { name: rec.name, path: rec.path, size: rec.size },
          getThumbnail: async () => {
            if (timCanvasCache.has(`pack:${rec.path}`)) return timCanvasCache.get(`pack:${rec.path}`);
            const up = unpackConcat(await readEntry(rec), config.containers?.concat, config.m3a, config.models);
            const firstTim = up.chunks.find((c) => c.type === 'TIM');
            const res = firstTim ? decodeTimToCanvas(firstTim.data) : null;
            const item = res?.canvas
              ? { kind: 'tim', name: rec.name, meta: `${res.width}×${res.height} pmode=${res.pmode}`, canvas: res.canvas }
              : null;
            timCanvasCache.set(`pack:${rec.path}`, item);
            return item;
          },
        });
      }
      for (const r of findBySuffix('.RAW')) {
        if (r.size !== expectedTpageBytes) continue;
        const pageMatch = r.name.match(/^TPAGE(\d+)\.RAW$/i);
        const page = pageMatch ? Number(pageMatch[1]) : -1;
        const clutBank = texCfg.tpage_clut_bank ?? 15;
        if (page < 0 && page !== clutBank) continue;
        assets.push({
          id: `img:${r.name}:raw`,
          kind: 'image',
          format: 'RAW',
          source: 'Resources',
          name: page === clutBank ? `${r.name} VRAM` : `${r.name} indices`,
          meta: page === clutBank ? 'BGR555 CLUT bank' : '256×256 4-bit TPAGE',
          badge: 'RAW',
          role: 'play',
          ref: { name: r.name, path: r.path, size: r.size },
          getThumbnail: async () => await decodeRawAsset(r),
        });
      }
      for (const [atlasKey, aCfg] of Object.entries(config.sprites?.atlases || {})) {
        assets.push({
          id: `img:${atlasKey}:sprite`,
          kind: 'image',
          format: 'SPRITE',
          source: 'Resources',
          name: atlasKey,
          meta: 'Sprite atlas',
          badge: 'SPRITE',
          wide: true,
          role: 'play',
          ref: { name: atlasKey, kind: 'sprite' },
          getThumbnail: async () => await decodeSpriteAtlasAsset(atlasKey, aCfg),
        });
      }
      for (const v of (config.ui_and_video?.videos || [])) {
        const rec = byPath.get(normalizeDiscPath(v));
        assets.push({
          id: `str:${v}`,
          kind: 'video',
          format: 'STR',
          source: 'Resources',
          name: String(v).split(/[\\/]/).pop(),
          meta: 'FMV video',
          badge: '.STR',
          role: 'play',
          ref: { path: rec ? rec.path : v },
          getThumbnail: rec ? async () => (await decodeVideoFirstFrame(rec))?.canvas || null : null,
        });
      }
      for (const d of await listDemoInputs()) {
        assets.push({
          id: `demo:${d.path || d.name}`,
          kind: 'script',
          format: 'INPUT',
          source: 'Resources',
          name: d.name || d.path,
          meta: `${d.frameBytes} B/frame`,
          badge: 'INPUT',
          subType: 'demo',
          role: 'play',
          ref: d,
        });
      }
      return assets;
    };

    const exportAsset = async (assetId, format = 'json') => {
      assertActive();
      const fmt = String(format || 'json').toLowerCase();
      const id = String(assetId || '');
      const enc = (obj) => new TextEncoder().encode(`${JSON.stringify(obj, null, 2)}\n`);

      if (id.startsWith('s3d:')) {
        const key = id.slice(4);
        const parsed = await getS3D(key);
        if (!parsed) return null;
        const safeName = key.replace(/[\\/]/g, '_');
        if (fmt === 'json') {
          return {
            mimeType: 'application/json',
            filename: `${safeName}.s3d.json`,
            bytes: enc({ name: key, packed: packedS3DEntries.has(key.toUpperCase()), vertices: parsed.nVerts, frames: parsed.nFrames, buckets: parsed.buckets?.length || 0, mesh: parsed }),
          };
        }
        return { mimeType: 'application/json', filename: `${safeName}.json`, bytes: enc(parsed) };
      }
      if (id.startsWith('xad:')) {
        const parsed = await getXadTable(id.slice(4));
        if (!parsed) return null;
        return { mimeType: 'application/json', filename: `${parsed.name}.json`, bytes: enc(parsed) };
      }
      if (id.startsWith('wec:')) {
        const wName = id.slice(4);
        const rec = sortedWEC.find((w) => w.name === wName || w.name.replace(/\.WEC$/i, '').toUpperCase() === wName.toUpperCase());
        if (!rec) return null;
        const parsed = await getWec(rec);
        return parsed ? { mimeType: 'application/json', filename: `${rec.name}.json`, bytes: enc(parsed) } : null;
      }
      if (id.startsWith('m3d:')) {
        const key = id.slice(4);
        const item = m3dChunks.find((m) => m.key === key || m.label === key);
        if (!item) return null;
        const parsed = sessionObj.loadM3D(item);
        return parsed ? { mimeType: 'application/json', filename: `${item.key}.m3d.json`, bytes: enc(parsed) } : null;
      }
      if (id.startsWith('demo:')) {
        const loaded = await loadDemoInput(id.slice(5));
        if (!loaded) return null;
        const clean = { path: loaded.path, name: loaded.name, frameCount: loaded.frameCount, frameBytes: loaded.frameBytes, frames: loaded.frames };
        return { mimeType: 'application/json', filename: `${loaded.name}.json`, bytes: enc(clean) };
      }
      if (id.startsWith('sfx:')) {
        const bank = listSfxBanks().find((b) => b.name.toUpperCase() === id.slice(4).toUpperCase());
        if (!bank) return null;
        const decoded = decodeSfxBank(await readEntry(bank.sgd), await readEntry(bank.smp), config.audio?.sfx);
        if (!decoded) return null;
        if (fmt === 'wav' && decoded.wavs?.[0]) {
          const w = decoded.wavs[0];
          const blob = pcmToWavBlob(w.pcm, 1, w.hz);
          return { mimeType: 'audio/wav', filename: `${bank.name}_000.wav`, bytes: new Uint8Array(await blob.arrayBuffer()) };
        }
        return {
          mimeType: 'application/json',
          filename: `${bank.name}.sfx.json`,
          bytes: enc({ name: bank.name, nSfx: decoded.nSfx, wavCount: decoded.wavs.length, sounds: decoded.wavs.map(({ pcm, ...rest }) => rest) }),
        };
      }
      const raw = await readResource(id);
      if (raw) {
        return { mimeType: 'application/octet-stream', filename: id.split(/[\\/]/).pop() || 'resource.bin', bytes: raw };
      }
      return null;
    };

    const sessionObj = {
      parserId: psxWarthogParser.id,
      workerCodecsUrl: new URL('../../common/worker_codecs.js', import.meta.url).href,
      summary: {
        exe: disc.exeName,
        region: disc.region,
        volumeId: disc.volumeId,
        build: matchedBuild ? {
          id: matchedBuild.id,
          type: matchedBuild.config.build_type || null,
          label: matchedBuild.config.label || null,
          date: matchedBuild.config.build_date || null,
        } : null,
        title: config.title,
        entryCount: entries.length,
        s3dCount: s3dEntries.size,
        packedS3DCount: packedS3DEntries.size,
        unusedS3DCount: unusedS3D.length,
        wecUnreferencedS3DCount: unusedS3D.length,
        m3dCount: m3dChunks.length,
        wecCount: wecEntries.length,
      },
      capabilities: [
        'headless_resources',
        'unified_assets',
        'headless_export',
        'images',
        'sprites',
        'sprite_animations',
        's3d',
        's3d_animation_patches',
        'packed_s3d',
        'm3d',
        'm3d_vct_colors',
        'action_scripts',
        'm3a',
        'm3a_expression_tables',
        'face_animation_patches',
        'wec',
        'audio_spu',
        'audio_xa',
        'xad_table',
        'concat_tail',
        'video_str',
        'ui_bs',
        'demo_input',
        'worker_codecs',
      ],
      listResources,
      readResource,
      listAssets,
      listUnifiedAssets,
      exportAsset,
      listPackedS3D: () => sortedPackedS3D.map((p) => ({ ...p })),
      listXadTables,
      getXadTable,
      inspectContainerTail,
      listVideos,
      readVideoFrameBytes,
      readVideoAudioRaw,
      readVideoAudioChunk,
      decodeVideoFirstFrame,
      decodeVideoFrame,
      decodeVideoAudioToWavBlob,
      listBsScreens,
      decodeBsScreen,
      listDemoInputs,
      loadDemoInput,
      formatButtons: formatPsxButtons,
      shouldAdvanceAnimation: shouldAdvanceModelAnimation,
      getFaceFramePatches: (m3a, frameIdx, options) => buildM3AFramePatches(m3a, frameIdx, options),
      getS3DFramePatches: (animation, frameIdx, options) => buildS3DFramePatches(animation, frameIdx, options),
      resolveAutoBlinkFrame: (timeSec, eyesM3a, blinkConfig) => resolveAutoBlinkFrame(timeSec, eyesM3a, blinkConfig || config.m3a?.auto_blink),
      resolveExpressionFrame: (actorOrKey, expressionIndex) => resolveExpressionFrame(config.m3a?.expression_tables, actorOrKey, expressionIndex),
      getActorExpressions: (actorOrKey) => getActorExpressions(config.m3a?.expression_tables, actorOrKey),
      getExpressionTables: () => (config.m3a?.expression_tables ? structuredClone(config.m3a.expression_tables) : null),
      listSpriteAnimations: async () => {
        assertActive();
        const animSpecs = config.sprites?.animations && typeof config.sprites.animations === 'object'
          ? Object.entries(config.sprites.animations)
          : [];
        const atlases = Object.keys(config.sprites?.atlases || {});
        const out = [];
        for (const atlasKey of atlases) {
          const decoded = await sessionObj.getSpriteAnimation(`atlas:${atlasKey}`);
          if (!decoded) continue;
          out.push({
            id: decoded.id,
            atlasKey,
            frameCount: decoded.frames.length,
            fps: decoded.fps,
            width: decoded.width,
            height: decoded.height,
          });
        }
        for (const [id, spec] of animSpecs) {
          const atlasKey = spec?.atlas || id;
          if (!config.sprites?.atlases?.[atlasKey]) continue;
          const decoded = await sessionObj.getSpriteAnimation(id);
          if (!decoded) continue;
          out.push({
            id,
            atlasKey,
            frameCount: decoded.frames.length,
            fps: decoded.fps,
            width: decoded.width,
            height: decoded.height,
          });
        }
        return out;
      },
      getSpriteAnimation: async (id) => {
        assertActive();
        const rawId = String(id || '');
        const animSpec = config.sprites?.animations?.[rawId] || null;
        const atlasKey = rawId.startsWith('atlas:')
          ? rawId.slice(6)
          : (animSpec?.atlas || rawId);
        const aCfg = config.sprites?.atlases?.[atlasKey];
        if (!aCfg) return null;
        let res = spriteAtlasCache.get(atlasKey);
        if (!res) {
          const br = byPath.get(normalizeDiscPath(aCfg.bot));
          const ir = byPath.get(normalizeDiscPath(aCfg.inf));
          if (!br || !ir) return null;
          res = decodeBotInfAtlas(await readEntry(br), await readEntry(ir), {
            ...aCfg,
            entry_bytes: config.sprites?.entry_bytes ?? 16,
          });
          spriteAtlasCache.set(atlasKey, res);
        }
        if (!res?.frames?.length || res.frames.length < 2) return null;
        return buildSpriteSheetAnimation({ ...res, id: animSpec?.id || atlasKey }, animSpec);
      },
      dispose,
      getTextureCanvas,
      getS3D,
      getM3A,
      getWec,
      listS3D: () => [...sortedS3D],
      isS3DUnused: (name) => !usedS3D.has(String(name || '').toUpperCase()),
      isS3DReferencedByWec: (name) => usedS3D.has(String(name || '').toUpperCase()),
      listUnusedS3D: () => [...unusedS3D],
      listM3D: () => m3dChunks,
      listActionScripts: async (profileId, actorType) => {
        assertActive();
        const key = `${profileId}:${actorType}`;
        if (actionScriptsCache.has(key)) return actionScriptsCache.get(key);
        const profile = config.models?.action_timeline_profiles?.[profileId];
        if (!profile) throw new RangeError(`Unknown action timeline profile: ${profileId}.`);
        if (profile.region !== disc.region) {
          throw new Error(`Action scripts for ${profile.region} cannot be used with ${disc.region} disc.`);
        }
        const overlayPath = discCfg.overlays?.game?.path;
        if (!overlayPath) throw new Error('Configured game overlay path (disc.overlays.game.path) is missing.');
        const overlayEntry = byPath.get(normalizeDiscPath(overlayPath));
        if (!overlayEntry) throw new Error(`Configured action overlay not found: ${overlayPath}.`);
        const scripts = decodeActionScripts(await readEntry(overlayEntry), profile, actorType);
        actionScriptsCache.set(key, scripts);
        return scripts;
      },
      loadM3D: (item) => {
        assertActive();
        const m3dCfg = {
          ...config.models?.m3d,
          ...matchedBuild?.config?.models?.m3d,
        };
        let parsed;
        if (!m3dCfg?.playback) {
          parsed = parseM3DAnimated(item.data, m3dCfg);
        } else {
          const regionConfig = config.regions?.[disc.region];
          if (!regionConfig) {
            console.warn(`[${psxWarthogParser.id}] Unknown disc region; using the viewer's default M3D FPS.`);
          }
          const refreshRateHz = regionConfig ? regionConfig.refresh_rate_hz : null;
          parsed = parseM3DAnimated(item.data, {
            ...m3dCfg,
            playback: { ...m3dCfg.playback, refresh_rate_hz: refreshRateHz },
          });
        }
        if (!parsed) return null;
        const filename = item.actorInfo?.vct?.toUpperCase();
        if (!filename) return parsed;
        const vct = vctCache.get(filename);
        if (!vct) throw new Error(`VCT was not loaded for ${item.key}: ${filename}.`);
        let maxVertexIndex = -1;
        for (const bucket of parsed.buckets) {
          for (const index of bucket.vidx) maxVertexIndex = Math.max(maxVertexIndex, index);
        }
        if (vct.count > parsed.nRaw || vct.count <= maxVertexIndex) {
          throw new RangeError(
            `VCT ${filename} has ${vct.count} entries, but ${item.key} uses vertex indices through ${maxVertexIndex} of ${parsed.nRaw}.`,
          );
        }
        return { ...parsed, vct: { ...vct, source: filename } };
      },
      listWEC: () => [...sortedWEC],
      listSfxBanks,
      decodeSfxBank: async (bank) => decodeSfxBank(await readEntry(bank.sgd), await readEntry(bank.smp), config.audio?.sfx),
      pcmToWavBlob,
      scanXaTracks: async () => {
        assertActive();
        const xaPath = config.audio?.xa?.path;
        if (!xaPath) return [];
        const xaEntry = byPath.get(normalizeDiscPath(xaPath));
        if (!xaEntry) throw new Error(`Configured XA resource not found: ${xaPath}.`);
        return xaScanner.scan([xaEntry], config.audio?.xa);
      },
      readXaTrackRaw: async (tr, relStart = 0, count = 1024) => {
        assertActive();
        if (!tr) return null;
        const totalSpan = tr.endSec - tr.startSec + 1;
        if (relStart >= totalSpan) return null;
        const sectors = Math.min(Math.max(1, count | 0), totalSpan - relStart);
        const raw = await disc.readRawSectors(tr.absLba + tr.startSec + relStart, sectors);
        return {
          raw,
          sectors,
          sectorRaw: disc.sectorRaw,
          subhdrOffset: disc.subhdrOffset,
          ch: tr.ch,
          sampleRate: config.audio?.xa?.sample_rate ?? 37800,
          totalSpan,
        };
      },
      decodeXaTrackToWavBlob: async (tr) => {
        assertActive();
        return decodeXaTrackToWavBlob(disc, tr, config.audio?.xa);
      },
      loadImages: async () => {
        assertActive();
        const items = [];
        const tims = [...findBySuffix('.TIM')];
        const containerRecs = (config.ui_and_video?.tim_containers || [])
          .map((pk) => byPath.get(normalizeDiscPath(pk)))
          .filter(Boolean);
        const containerBufs = await mapLimit(containerRecs, 4, (rec) => readEntry(rec));
        for (let ci = 0; ci < containerRecs.length; ci++) {
          const rec = containerRecs[ci];
          const up = unpackConcat(containerBufs[ci], config.containers?.concat, config.m3a, config.models);
          up.chunks.filter((c) => c.type === 'TIM').forEach((c, i) => {
            tims.push({ name: `${rec.name.replace(/\.BIN$/i, '')}_${String(i).padStart(3, '0')}.TIM`, mem: c.data });
          });
        }
        const decodedTims = await mapLimit(tims, 6, async (t) => {
          const res = decodeTimToCanvas(t.mem || await readEntry(t));
          return res ? { kind: 'tim', name: t.name, meta: `${res.width}×${res.height} pmode=${res.pmode}`, canvas: res.canvas } : null;
        });
        for (const dt of decodedTims) if (dt) items.push(dt);
        const embeddedList = Array.isArray(config.ui_and_video?.embedded_tims)
          ? config.ui_and_video.embedded_tims
          : [];
        const embeddedResults = await mapLimit(embeddedList, 4, async (spec, idx) => {
          if (!spec?.path) return null;
          const rec = byPath.get(normalizeDiscPath(spec.path));
          const embOff = parseOffsetValue(spec.offset);
          if (!rec || embOff < 0) return null;
          const containerBytes = await readEntry(rec);
          const timSig = parseHexSignature(spec.signature_hex);
          let found = -1;
          for (let i = embOff; i + Math.max(20, timSig.length) <= containerBytes.length; i += 4) {
            let ok = true;
            for (let k = 0; k < timSig.length; k++) {
              if (containerBytes[i + k] !== timSig[k]) {
                ok = false;
                break;
              }
            }
            if (ok) {
              found = i;
              break;
            }
          }
          if (found < 0) return null;
          const res = decodeTimToCanvas(containerBytes.subarray(found));
          return res
            ? {
                kind: 'tim',
                name: spec.name || deriveEmbeddedName(rec.name, idx),
                meta: `${res.width}×${res.height} pmode=${res.pmode} (embedded)`,
                canvas: res.canvas,
              }
            : null;
        });
        for (const er of embeddedResults) if (er) items.push(er);
        const rawFiles = findBySuffix('.RAW');
        const decodedRaws = await mapLimit(rawFiles, 6, (raw) => decodeRawAsset(raw));
        for (const dr of decodedRaws) if (dr) items.push(dr);
        const spriteEntries = Object.entries(config.sprites?.atlases || {});
        const decodedSprites = await mapLimit(spriteEntries, 4, ([atlasKey, aCfg]) => decodeSpriteAtlasAsset(atlasKey, aCfg));
        for (const ds of decodedSprites) if (ds) items.push(ds);
        return items;
      },
      readMetaText: async (relPath) => {
        assertActive();
        const rec = byPath.get(normalizeDiscPath(relPath));
        if (!rec) return '';
        const b = await readEntry(rec);
        const z = b.indexOf(0);
        return new TextDecoder('ascii').decode(z >= 0 ? b.subarray(0, z) : b);
      },
    };
    return sessionObj;
  },
};

export default psxWarthogParser;
