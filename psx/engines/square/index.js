/**
 * Experimental Square (PS1 / TOSE port) parser module for RDK.PG (`psx/engines/square/`).
 * Reuses hardware-standard PS1 decoders from `psx/common/` (ISO9660 Mode2, TIM, STR, XA)
 * and parses Square container tables (`u32 count + u32 offsets[]`), sector-aligned TIM packs
 * (`LASS.BIN`, `ENDPICS.BIN`, `PICCHARA.BIN`, `TECPICG.BIN`), and `MAP_TIM.BIN` 2-level banks.
 *
 * Scope: experimental asset inspection base (2D/TIM/FMV/STR/container inventory).
 * `SNTp` / `CROBGM` / `CROSSE` audio decoding and `DATA/*.DAT` field maps remain pending.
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
import { buildMidiFile } from '../../common/audio/midi.js';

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
 * Parse a Square/TOSE `u32 count + u32 offsets[count]` offset table at offset 0.
 * Returns null if the bytes do not look like a sane monotonic table.
 */
export function parseSquareOffsetTable(bytes, totalSize = bytes?.length || 0, maxCount = 512) {
  if (!bytes || bytes.byteLength < 8) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint32(0, true);
  if (count < 1 || count > maxCount) return null;
  const tableBytes = 4 + count * 4;
  if (tableBytes > bytes.byteLength) return null;
  const offsets = [];
  let prev = 0;
  for (let i = 0; i < count; i++) {
    const off = dv.getUint32(4 + i * 4, true);
    if (off < tableBytes || off >= totalSize || (i > 0 && off < prev)) return null;
    offsets.push(off);
    prev = off;
  }
  return { count, offsets };
}

/**
 * Scan a buffer for valid sector-aligned (2048 B) PS1 TIM headers.
 */
export function scanSectorAlignedTims(bytes, maxItems = 64) {
  const out = [];
  if (!bytes || bytes.byteLength < 20) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sectorSize = 2048;
  for (let pos = 0; pos + 20 <= bytes.byteLength && out.length < maxItems; pos += sectorSize) {
    if (dv.getUint32(pos, true) !== 0x10) continue;
    const flags = dv.getUint32(pos + 4, true);
    if ((flags & 0xFFFFFFF0) !== 0) continue;
    const pmode = flags & 0x07;
    if (pmode > 3) continue;
    let cur = pos + 8;
    if (flags & 0x08) {
      if (cur + 12 > bytes.byteLength) continue;
      const clen = dv.getUint32(cur, true);
      if (clen < 12 || clen > 0x10000 || cur + clen > bytes.byteLength) continue;
      cur += clen;
    }
    if (cur + 12 > bytes.byteLength) continue;
    const plen = dv.getUint32(cur, true);
    if (plen < 12 || cur + plen > bytes.byteLength) continue;
    out.push({ offset: pos, length: cur + plen - pos });
  }
  return out;
}

/**
 * Segment a raw PS1 SPU ADPCM bank (e.g. `SND/CHRONO.VB`) using hardware loop-end flags
 * (`block[1] & 0x01`), skipping 16-byte silent dummy/terminator blocks.
 */
export function parseSpuAdpcmSegments(bytes, { minBytes = 32 } = {}) {
  const out = [];
  if (!bytes || bytes.byteLength < 16) return out;
  const nBlocks = Math.floor(bytes.byteLength / 16);
  let startBlock = 0;
  for (let bi = 0; bi < nBlocks; bi++) {
    const flg = bytes[bi * 16 + 1];
    if ((flg & 0x01) !== 0) {
      const start = startBlock * 16;
      const end = (bi + 1) * 16;
      const size = end - start;
      if (size >= minBytes) {
        out.push({ index: out.length, offset: start, size, endFlag: flg });
      }
      startBlock = bi + 1;
    }
  }
  return out;
}

/**
 * Parse a Square/TOSE `SNTp` bank header (`0x70544E53`) per `SLUS_013.63 func_80045BC0`.
 */
export function parseSntpHeader(bytes) {
  if (!bytes || bytes.byteLength < 16) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x70544E53) return null;
  return {
    magic: 'SNTp',
    sizeOrMeta: dv.getUint32(4, true),
    entryCount: dv.getUint16(8, true),
    pitchOrBase: dv.getUint16(10, true),
    tableEndOffset: 16 + (dv.getUint16(8, true) << 4),
  };
}

/**
 * Verified `0x80..0xFF` opcode jump-table from `SLUS_013.63 @ 0x8003505C` (`func_800431E4`).
 * Confirmed against binary table entries (`tAddr = 0x80034500`, 32 unique handlers; remaining 82 -> `0x80043d14` noop).
 */
export const CT_SEQ_OPCODE_NAMES = Object.freeze({
  0x80: 'end_or_note_dispatch',   // 0x80043478 -> func_80043D44
  0x81: 'noop',                   // 0x80043d14
  0x82: 'noop',                   // 0x80043d14
  0x83: 'handler_800434f8',       // 0x800434f8
  0x84: 'handler_80043518',       // 0x80043518
  0x85: 'loop_or_callback',       // 0x80043558 (a2+58, callback 0x80099968)
  0x86: 'loop_marker_jump',       // 0x800436bc (a2+56, scan 0x218000+v1)
  0x87: 'set_program',            // 0x80043744 (*(short*)(a2+48) = param)
  0x88: 'pitch_bend_or_detune',   // 0x8004374c (a2+50/+52/+54 + SpuSetVoiceNote)
  0x89: 'handler_800438d4',       // 0x800438d4
  0x8a: 'handler_800438e0',       // 0x800438e0
  0x8b: 'handler_800438e8',       // 0x800438e8
  0x8c: 'key_off_channel_voices', // 0x80043918 (func_80047F14 + func_800464D4)
  0x90: 'handler_800439a8',
  0x91: 'handler_800439a8',
  0x92: 'handler_800439a8',
  0x93: 'handler_800439a8',
  0x94: 'handler_800439a8',
  0x95: 'handler_800439a8',
  0x96: 'handler_800439a8',
  0x97: 'handler_800439a8',
  0xa0: 'handler_80043a24',
  0xa1: 'handler_80043a34',
  0xa2: 'handler_80043a58',
  0xa3: 'handler_80043a88',
  0xa4: 'handler_80043a98',
  0xa5: 'handler_80043aa8',
  0xb0: 'voice_param_or_adsr',    // 0x80043b5c (func_80046670 / func_80046528)
  0xb1: 'voice_param_or_adsr',
  0xb2: 'voice_param_or_adsr',
  0xb3: 'voice_param_or_adsr',
  0xb4: 'voice_param_or_adsr',
  0xb5: 'voice_param_or_adsr',
  0xb6: 'voice_param_or_adsr',
  0xb7: 'voice_param_or_adsr',
  0xb8: 'voice_param_or_adsr',
  0xc0: 'set_channel_note_pair',  // 0x80043bd8 (*(short*)a3 = op, *(short*)(a3+2) = param)
  0xd0: 'env_param_66',           // 0x80043c30 (a2+66 signed)
  0xd1: 'env_param_70_72',        // 0x80043c48 (a2+70, a2+72)
  0xd2: 'env_param_74_80',        // 0x80043c6c (a2+74 signed, a2+80=0)
  0xd3: 'env_param_76_78',        // 0x80043c88 (a2+76, a2+78)
  0xd4: 'env_param_82',           // 0x80043c98 (a2+82 signed byte)
  0xd5: 'env_param_84_86',        // 0x80043cb8 (a2+84, a2+86)
  0xd6: 'env_param_90',           // 0x80043cc8 (a2+90 signed)
  0xd7: 'env_param_92_94',        // 0x80043cdc (a2+92, a2+94=0)
  0xd8: 'env_param_96',           // 0x80043ce8 (a2+96 signed)
  0xd9: 'env_param_90_pos',       // 0x80043d04 (a2+90)
  0xda: 'env_param_90_neg',       // 0x80043d0c (a2+90)
});

/**
 * Parse a Chrono Trigger PS1 `0x22` (BGM) / `0x23` (SFX) sequence (`SLUS_013.63 func_80041CC0` / `func_800431E4`).
 */
export function parseCtSeq(bytes, { maxEventsPerTrack = 8192 } = {}) {
  if (!bytes || bytes.byteLength < 8) return null;
  const magic = bytes[0];
  if (magic !== 0x22 && magic !== 0x23) return null;
  const ppqn = bytes[1] || 48;
  const bpm = bytes[2] || 120;
  const trackCount = bytes[3];
  if (trackCount < 1 || trackCount > 32) return null;
  const tableEnd = 4 + trackCount * 4;
  if (tableEnd > bytes.byteLength) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tracks = [];
  for (let t = 0; t < trackCount; t++) {
    const rel = dv.getUint32(4 + t * 4, true) & ~3;
    let pos = tableEnd + rel;
    if (pos + 4 > bytes.byteLength) {
      tracks.push([]);
      continue;
    }
    const events = [];
    let tick = 0;
    for (let k = 0; k < maxEventsPerTrack && pos + 4 <= bytes.byteLength; k++) {
      const w = dv.getUint32(pos, true);
      pos += 4;
      let delta = (w >>> 22) & 0x3FF;
      if (delta === 1023) {
        if (pos + 4 > bytes.byteLength) break;
        delta = dv.getUint32(pos, true) >>> 14;
        pos += 4;
      }
      const cmdOrNote = (w >>> 14) & 0xFF;
      tick += delta;
      if (cmdOrNote < 128) {
        const velocity = Math.min(127, (w >>> 7) & 0x78);
        let dur = w & 0x3FF;
        if (dur === 1023) {
          if (pos + 4 > bytes.byteLength) break;
          dur = dv.getUint32(pos, true) >>> 14;
          pos += 4;
        }
        events.push({ kind: 'note', tick, note: cmdOrNote, velocity, duration: dur });
      } else {
        events.push({
          kind: 'cmd',
          tick,
          cmd: cmdOrNote,
          name: CT_SEQ_OPCODE_NAMES[cmdOrNote] || 'noop_or_unknown',
          param: w & 0x3FFF,
        });
        if (cmdOrNote === 0x80) break;
      }
    }
    tracks.push(events);
  }
  return {
    kind: magic === 0x22 ? 'bgm' : 'sfx',
    magic,
    ppqn,
    bpm,
    tempoUsPerQn: Math.round(60000000 / Math.max(1, bpm)),
    trackCount,
    tracks,
  };
}

/**
 * Convert a parsed Chrono Trigger `0x22`/`0x23` sequence into an SMF Type-1 MIDI byte array.
 * Note: control opcodes >= 0x80 are preserved as count metadata; instrument program mapping from
 * `SNTp` tables remains pending.
 */
export function convertCtSeqToMidi(bytes, opts = {}) {
  const seq = parseCtSeq(bytes, opts);
  if (!seq) return null;
  const midiTracks = seq.tracks.map((evs, ti) => {
    const ch = ti & 0x0F;
    const out = [];
    for (const ev of evs) {
      if (ev.kind === 'note' && ev.duration > 0) {
        const vel = Math.max(1, Math.min(127, ev.velocity || 96));
        out.push({ tick: ev.tick, bytes: [0x90 | ch, ev.note & 0x7F, vel] });
        out.push({ tick: ev.tick + ev.duration, bytes: [0x80 | ch, ev.note & 0x7F, 0] });
      } else if (ev.kind === 'cmd' && ev.cmd === 0x87) {
        // Verified `set_program` (SLUS_013.63 @ 0x80043744): emit raw SNTp slot as MIDI Program Change.
        out.push({ tick: ev.tick, bytes: [0xC0 | ch, ev.param & 0x7F] });
      }
    }
    return out;
  });
  return {
    seq,
    midi: buildMidiFile({
      ppqn: seq.ppqn,
      tempoUsPerQn: seq.tempoUsPerQn,
      format: 1,
      tracks: midiTracks,
    }),
  };
}

export const psxSquareBaseParser = {
  id: 'psx-square',
  version: '2.0.3',
  api_version: 1,
  platform: 'psx',
  engine: 'square-psx',
  experimental: true,

  canMount(file, config) {
    return Boolean(file && file.size >= 2352 * 32 && config && config.platform === 'psx' && config.parser_id === 'psx-square');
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

    let disposed = false;
    const assertActive = () => {
      if (disposed) throw new Error(`[${psxSquareBaseParser.id}] Session has been disposed.`);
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
    const workerCodecsUrl = new URL('../../common/worker_codecs.js', import.meta.url).href;

    const strEntries = entries.filter((e) => e.path.toUpperCase().endsWith('.STR'));
    const timEntries = entries.filter((e) => e.path.toUpperCase().endsWith('.TIM'));
    const vbEntries = entries.filter((e) => e.path.toUpperCase().endsWith('.VB'));
    const timPackPaths = Array.isArray(config.formats?.tim_packs?.files)
      ? config.formats.tim_packs.files
      : [];
    const vbCache = new Map();
    const timCanvasCache = new Map();
    const packPreviewCache = new Map();
    let mapTimCache = null;

    const loadVbBank = async (relPath) => {
      const key = normalizePath(relPath);
      if (vbCache.has(key)) return vbCache.get(key);
      const raw = await readResource(relPath);
      if (!raw) return null;
      const segments = parseSpuAdpcmSegments(raw);
      const bank = { path: relPath, raw, segments };
      vbCache.set(key, bank);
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
      return probed.filter((p) => p && !p.isAudioOnly);
    };

    const decodeStandaloneTim = async (rec) => {
      if (timCanvasCache.has(rec.path)) return timCanvasCache.get(rec.path);
      try {
        const bytes = await readEntry(rec);
        const decoded = decodeTimToCanvas(bytes);
        if (!decoded?.canvas) {
          timCanvasCache.set(rec.path, null);
          return null;
        }
        const entry = {
          name: rec.path,
          path: rec.path,
          kind: 'TIM',
          category: 'tim',
          meta: `${decoded.width}×${decoded.height}${decoded.clutCount > 1 ? ` · ${decoded.clutCount} CLUT` : ''}`,
          width: decoded.width,
          height: decoded.height,
          clutCount: decoded.clutCount || 1,
          clutIndex: decoded.clutIndex || 0,
          renderClut: decoded.renderClut || null,
          canvas: decoded.canvas,
        };
        timCanvasCache.set(rec.path, entry);
        return entry;
      } catch {
        timCanvasCache.set(rec.path, null);
        return null;
      }
    };

    const decodePackTimPreviews = async (packPath, maxPerPack = 8, capLimit = 1024 * 1024) => {
      const key = `${normalizePath(packPath)}:${maxPerPack}:${capLimit}`;
      if (packPreviewCache.has(key)) return packPreviewCache.get(key);
      const rec = byPath.get(normalizePath(packPath));
      if (!rec || rec.size > 16 * 1024 * 1024) return [];
      const out = [];
      try {
        const capBytes = Math.min(rec.size, capLimit);
        const buf = await disc.readUserData(rec.absLba, capBytes);
        const found = scanSectorAlignedTims(buf, maxPerPack);
        for (let i = 0; i < found.length; i++) {
          const slice = buf.subarray(found[i].offset, found[i].offset + found[i].length);
          const decoded = decodeTimToCanvas(slice);
          if (decoded?.canvas) {
            out.push({
              name: `${rec.path}#${i}`,
              path: rec.path,
              kind: 'TIM',
              category: 'tim_pack',
              meta: `${decoded.width}×${decoded.height}${decoded.clutCount > 1 ? ` · ${decoded.clutCount} CLUT` : ''} · pack @0x${found[i].offset.toString(16)}`,
              offset: found[i].offset,
              width: decoded.width,
              height: decoded.height,
              clutCount: decoded.clutCount || 1,
              clutIndex: decoded.clutIndex || 0,
              renderClut: decoded.renderClut || null,
              canvas: decoded.canvas,
            });
          }
        }
      } catch {
        // Skip unreadable pack
      }
      packPreviewCache.set(key, out);
      return out;
    };

    const loadImages = async () => {
      assertActive();
      const maxPerPack = Number(config.formats?.tim_packs?.max_preview_per_pack ?? 8);
      const [standalone, packGroups] = await Promise.all([
        mapLimit(timEntries, 6, (rec) => decodeStandaloneTim(rec)),
        mapLimit(timPackPaths, 4, (packPath) => decodePackTimPreviews(packPath, maxPerPack, 1024 * 1024)),
      ]);
      const images = [];
      for (const item of standalone) if (item) images.push(item);
      for (const grp of packGroups) for (const item of grp) images.push(item);
      return images;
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
      for (const packPath of timPackPaths) {
        const rec = byPath.get(normalizePath(packPath));
        if (!rec || rec.size > 16 * 1024 * 1024) continue;
        assets.push({
          id: `img:${rec.path}:pack0`,
          kind: 'image',
          format: 'TIM',
          source: 'TIM Packs',
          name: rec.path,
          meta: `${Math.round(rec.size / 1024)} KB pack`,
          badge: 'PACK',
          role: 'play',
          ref: { name: rec.path, path: rec.path, size: rec.size },
          getThumbnail: async () => {
            const items = await decodePackTimPreviews(packPath, 1, 256 * 1024);
            return items[0] || null;
          },
        });
      }
      for (const e of vbEntries) {
        assets.push({
          id: `sfx:${e.path}`,
          kind: 'audio',
          format: 'ADPCM',
          source: 'Audio',
          name: e.path,
          meta: `SPU ADPCM bank (${Math.round(e.size / 1024)} KB)`,
          badge: '.VB',
          role: 'play',
          ref: { name: e.path, path: e.path, size: e.size, format: 'spu_adpcm_raw' },
        });
      }
      const probedStr = await mapLimit(strEntries, 6, (rec) => strProber.probe(rec, { full: false, cfg: videoCfg() }));
      for (let i = 0; i < strEntries.length; i++) {
        const rec = strEntries[i];
        const p = probedStr[i];
        if (p && p.isAudioOnly) {
          const chCount = Array.isArray(p.audioChannelIds) && p.audioChannelIds.length ? p.audioChannelIds.length : 1;
          const modeLabel = p.audioChannels === 1 ? 'Mono' : 'Stereo';
          const rateLabel = p.audioSampleRate || 37800;
          assets.push({
            id: `strxa:${rec.path}`,
            kind: 'audio',
            format: 'XA',
            source: 'Audio',
            name: rec.path,
            meta: `CD-XA audio bank · ${chCount} CH · ${modeLabel} ${rateLabel} Hz`,
            badge: '.XA STR',
            role: 'play',
            ref: { name: rec.path, path: rec.path, size: rec.size, format: 'xa_str' },
          });
        } else if (p && !p.isAudioOnly && p.frameCount > 0) {
          const dims = p.width && p.height ? `${p.width}×${p.height} · ` : '';
          assets.push({
            id: `str:${rec.path}`,
            kind: 'video',
            format: 'STR',
            source: 'FMV',
            name: rec.path,
            meta: `${dims}${p.fps || 15} FPS · ~${p.frameCount}f`,
            badge: '.STR',
            role: 'play',
            ref: { path: rec.path, name: rec.name, size: rec.size },
            getThumbnail: async () => (await decodeVideoFirstFrame(rec))?.canvas || null,
          });
        }
      }
      return assets;
    };

    return {
      parserId: psxSquareBaseParser.id,
      parserVersion: psxSquareBaseParser.version,
      disc,
      workerCodecsUrl,
      capabilities: [
        'headless_resources',
        'unified_assets',
        'images',
        'audio_spu',
        'audio_xa',
        'video_str',
        'worker_codecs',
      ],
      region: disc.region,
      exeName: disc.exeName,
      summary: {
        exe: disc.exeName,
        region: disc.region,
        entryCount: entries.length,
        s3dCount: 0,
        m3dCount: 0,
        wecCount: 0,
        timCount: timEntries.length,
        strCount: strEntries.length,
        experimental: true,
      },
      listResources: () => {
        assertActive();
        return entries.map((e) => ({ path: e.path, name: e.name, absLba: e.absLba, size: e.size }));
      },
      readResource,
      listS3D: () => [],
      getS3D: async () => null,
      listWEC: () => [],
      getWec: async () => null,
      getTextureCanvas: () => null,
      isS3DReferencedByWec: () => false,
      listUnifiedAssets,
      loadImages,
      listVideos,
      async scanXaTracks() {
        assertActive();
        const xaCandidates = entries.filter((e) => e.path.endsWith('.XA') || e.path.endsWith('.XAR'));
        const probedStr = await mapLimit(strEntries, 6, (rec) => strProber.probe(rec, { full: false, cfg: videoCfg() }));
        for (let i = 0; i < strEntries.length; i++) {
          if (probedStr[i]?.isAudioOnly) xaCandidates.push(strEntries[i]);
        }
        return xaScanner.scan(xaCandidates, { form2_stride: disc.form2Stride });
      },
      async readXaTrackRaw(tr, relStart = 0, count = 1024) {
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
          sampleRate: tr.sampleRate ?? 37800,
          totalSpan,
        };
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
        const filterCh = Array.isArray(probed.audioChannelIds) && probed.audioChannelIds.length > 1
          ? probed.audioChannelIds[0]
          : null;
        return {
          raw,
          sectors: probed.sectors,
          sectorRaw: disc.sectorRaw,
          subhdrOffset: disc.subhdrOffset,
          channels: probed.audioChannels === 1 ? 1 : 2,
          sampleRate: probed.audioSampleRate || 37800,
          filterCh,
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
      listSfxBanks() {
        assertActive();
        return vbEntries.map((e) => ({ name: e.path, path: e.path, size: e.size, format: 'spu_adpcm_raw' }));
      },
      async listSfxSamples(bankOrPath) {
        assertActive();
        const path = typeof bankOrPath === 'string' ? bankOrPath : bankOrPath?.path;
        if (!path) return [];
        const bank = await loadVbBank(path);
        return bank ? bank.segments.map((s) => ({ ...s, bankPath: bank.path, sampleRate: 11025 })) : [];
      },
      async decodeSfxSampleToWavBlob(sample, sampleRate = 11025) {
        assertActive();
        if (!sample?.bankPath) return null;
        const bank = await loadVbBank(sample.bankPath);
        if (!bank) return null;
        const slice = bank.raw.subarray(sample.offset, sample.offset + sample.size);
        const pcm = decodeSpuAdpcm(slice);
        return pcmToWavBlob(pcm, 1, sampleRate);
      },
      async decodeSfxBank(bankOrPath, sampleRate = 11025) {
        assertActive();
        const path = typeof bankOrPath === 'string' ? bankOrPath : bankOrPath?.path;
        if (!path) return null;
        const bank = await loadVbBank(path);
        if (!bank) return null;
        const wavs = bank.segments.map((seg) => {
          const slice = bank.raw.subarray(seg.offset, seg.offset + seg.size);
          const pcm = decodeSpuAdpcm(slice);
          const hz = sampleRate;
          let h = 0x811c9dc5;
          for (let i = 0; i < slice.length; i += 4) {
            h ^= slice[i];
            h = Math.imul(h, 0x01000193);
          }
          return {
            idx: seg.index,
            hz,
            hash: (h >>> 0).toString(16).padStart(8, '0').toUpperCase(),
            durationS: +(pcm.length / hz).toFixed(2),
            pcm,
          };
        });
        return { nSfx: bank.segments.length, wavs };
      },
      pcmToWavBlob,
      async listSntpTracks(relPath = 'SND/CROBGM.BIN') {
        assertActive();
        const raw = await readResource(relPath);
        if (!raw) return [];
        const out = [];
        for (let i = 0; i + 16 <= raw.byteLength; i += 4) {
          if (raw[i] === 0x53 && raw[i + 1] === 0x4E && raw[i + 2] === 0x54 && raw[i + 3] === 0x70) {
            const hdr = parseSntpHeader(raw.subarray(i, Math.min(raw.byteLength, i + 16)));
            if (hdr) out.push({ index: out.length, offset: i, ...hdr });
          }
        }
        return out;
      },
      async exportCtSeqToMidi(relPath = 'SND/CROBGM.BIN', byteOffset = 0xFC, maxBytes = 0x5000) {
        assertActive();
        const rec = byPath.get(normalizePath(relPath));
        if (!rec || byteOffset >= rec.size) return null;
        const len = Math.min(maxBytes, rec.size - byteOffset);
        const startSec = rec.absLba + Math.floor(byteOffset / 2048);
        const inSec = byteOffset % 2048;
        const buf = await disc.readUserData(startSec, inSec + len);
        return convertCtSeqToMidi(buf.subarray(inSec, inSec + len));
      },
      async listMapTimEntries(relPath = 'IMAI/MAP_TIM.BIN') {
        assertActive();
        if (mapTimCache && relPath === 'IMAI/MAP_TIM.BIN') return mapTimCache;
        const rec = byPath.get(normalizePath(relPath));
        if (!rec) return [];
        const outerBuf = await disc.readUserData(rec.absLba, 2048);
        const dv = new DataView(outerBuf.buffer, outerBuf.byteOffset, outerBuf.byteLength);
        const outerCount = dv.getUint32(0, true);
        const chunks = [];
        for (let ci = 0; ci < outerCount && 4 + (ci + 1) * 4 <= outerBuf.byteLength; ci++) {
          const coff = dv.getUint32(4 + ci * 4, true);
          const nextOff = ci + 1 < outerCount ? dv.getUint32(4 + (ci + 1) * 4, true) : rec.size;
          chunks.push({ ci, coff, nextOff });
        }
        const headBufs = await mapLimit(chunks, 6, (c) => {
          const inSec = c.coff % 2048;
          return disc.readUserData(rec.absLba + Math.floor(c.coff / 2048), inSec + 2048)
            .then((buf) => ({ buf, inSec }));
        });
        const items = [];
        for (let idx = 0; idx < chunks.length; idx++) {
          const { ci, coff, nextOff } = chunks[idx];
          const { buf: headBuf, inSec } = headBufs[idx];
          const view = headBuf.subarray(inSec);
          const hdv = new DataView(view.buffer, view.byteOffset, view.byteLength);
          if (hdv.getUint32(0, true) === 0x10) {
            items.push({ chunk: ci, index: 0, offset: coff, size: Math.max(0, nextOff - coff), kind: 'TIM' });
          } else {
            const subCount = hdv.getUint32(0, true);
            if (subCount > 0 && subCount <= 512) {
              for (let si = 0; si < subCount && 4 + (si + 1) * 4 <= view.byteLength; si++) {
                const soff = hdv.getUint32(4 + si * 4, true);
                const snext = si + 1 < subCount ? hdv.getUint32(4 + (si + 1) * 4, true) : (nextOff - coff);
                items.push({
                  chunk: ci,
                  index: si,
                  offset: coff + soff,
                  size: Math.max(0, snext - soff),
                  kind: 'TIM',
                });
              }
            }
          }
        }
        if (relPath === 'IMAI/MAP_TIM.BIN') mapTimCache = items;
        return items;
      },
      async decodeMapTimEntry(entry, relPath = 'IMAI/MAP_TIM.BIN') {
        assertActive();
        const rec = byPath.get(normalizePath(relPath));
        if (!rec || !entry || entry.offset < 0 || entry.offset >= rec.size) return null;
        const len = Math.min(entry.size || 131072, rec.size - entry.offset, 512 * 1024);
        const startSec = rec.absLba + Math.floor(entry.offset / 2048);
        const inSec = entry.offset % 2048;
        const buf = await disc.readUserData(startSec, inSec + len);
        return decodeTimToCanvas(buf.subarray(inSec, inSec + len));
      },
      dispose() {
        disposed = true;
        vbCache.clear();
        timCanvasCache.clear();
        packPreviewCache.clear();
        mapTimCache = null;
        strProber.clear();
        xaScanner.clear();
      },
    };
  },
};

export default psxSquareBaseParser;
