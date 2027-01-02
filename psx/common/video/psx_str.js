/**
 * Pure-JS Sony PlayStation .STR (Mode2/2352) FMV demuxer & decoder.
 * Reuses MDEC decoder from ./mdec.js and unified CD-XA ADPCM decoder from ../audio/spu_xa.js.
 */
import { decodeMdecBsToRgba } from './mdec.js';
import { decodeXaSectors, pcmToWavBlob } from '../audio/spu_xa.js';

const STR_HEADER_BYTES = 32;
const STR_VIDEO_PAYLOAD_BYTES = 2048 - STR_HEADER_BYTES; // 2016 bytes per video sector
const PROBE_CHUNK_SECTORS = 512; // ~1.2 MB max RAM per scan step
const AUDIO_CHUNK_SECTORS = 1024; // ~2.4 MB max RAM per audio decode step

function sectorCountForEntry(entry, discReader, cfg = {}) {
  const stride = cfg.form2_stride ?? discReader.form2Stride ?? 2336;
  return Math.floor(entry.size / stride);
}

function maxSafeStrSectors(entry, discReader) {
  const n2048 = Math.floor(entry.size / 2048);
  let limit = n2048;
  const rawSector = discReader.sectorRaw || 2352;
  if (discReader.file?.size) {
    const discSectors = Math.floor(discReader.file.size / rawSector);
    limit = Math.min(limit, Math.max(0, discSectors - entry.absLba));
  }
  if (discReader.isoFiles && typeof discReader.isoFiles.values === 'function') {
    for (const f of discReader.isoFiles.values()) {
      const fLba = f?.absLba ?? f?.lba;
      if (typeof fLba === 'number' && fLba > entry.absLba) {
        limit = Math.min(limit, fLba - entry.absLba);
      }
    }
  }
  return Math.max(0, limit);
}

async function resolveStrSectorCount(discReader, entry, cfg = {}) {
  const nStride = sectorCountForEntry(entry, discReader, cfg);
  const nMax = maxSafeStrSectors(entry, discReader);
  if (nStride <= 0 || nMax <= nStride) return nStride;

  // Probe the boundary right after floor(size / 2336): if STR video or realtime XA audio continues
  // there, this ISO9660 entry stores logical 2048-byte sectors instead of 2336-byte Form2 bytes.
  try {
    const firstRaw = await discReader.readRawSectors(entry.absLba, 1);
    const firstDv = new DataView(firstRaw.buffer, firstRaw.byteOffset + discReader.userOffset, 32);
    const firstIsVideo = isStrVideoPayload(firstDv);
    const firstW = firstIsVideo ? firstDv.getUint16(16, true) : 0;
    const firstH = firstIsVideo ? firstDv.getUint16(18, true) : 0;

    const probeLen = Math.min(2, nMax - nStride);
    const raw = await discReader.readRawSectors(entry.absLba + nStride, probeLen);
    for (let i = 0; i < probeLen; i++) {
      const base = i * discReader.sectorRaw;
      const submode = raw[base + discReader.subhdrOffset + 2];
      const dv = new DataView(raw.buffer, raw.byteOffset + base + discReader.userOffset, 32);
      if (isStrAudioSubheader(submode)) {
        return nMax;
      }
      if (isStrVideoPayload(dv)) {
        const frameNo = dv.getUint32(8, true);
        const w = dv.getUint16(16, true);
        const h = dv.getUint16(18, true);
        const isContinuation = (nStride <= 16 || frameNo > 1)
          && (!firstW || !w || (w === firstW && h === firstH));
        if (isContinuation) return nMax;
      }
    }
  } catch { /* keep conservative nStride if boundary read fails */ }
  return nStride;
}

function isStrVideoPayload(dv) {
  return dv.getUint16(0, true) === 0x0160 && dv.getUint16(2, true) === 0x8001;
}

function isStrAudioSubheader(submode) {
  // CD-XA ADPCM audio sector: Form2 audio bit (0x04) set, Data bit (0x08) clear
  // (handles both 0x64 realtime audio and 0x24 Form2 audio sectors).
  return (submode & 0x04) !== 0 && (submode & 0x08) === 0;
}

function inferPsxFps(frameCount, audioDurS, fallbackFps = 15) {
  if (frameCount > 4 && audioDurS > 0.25) {
    const raw = frameCount / audioDurS;
    const standards = [12.5, 15, 23.976, 24, 25, 29.97, 30];
    for (const std of standards) {
      if (Math.abs(raw - std) / std <= 0.04) return std;
    }
    if (raw >= 8 && raw <= 60) return +raw.toFixed(2);
  }
  return fallbackFps;
}

/**
 * Fast header-only probe for a PSX .STR entry (reads only the first `maxProbeSectors`
 * sectors instead of scanning the entire FMV). Marks `fastProbe: true` and `frames: null`
 * so callers can run full `probeStrEntry()` lazily when opening/playing a specific video.
 */
export async function fastProbeStrEntry(discReader, entry, cfg = {}) {
  if (!entry) return null;
  const nStride = sectorCountForEntry(entry, discReader, cfg);
  if (nStride <= 0) return null;
  const nMax = maxSafeStrSectors(entry, discReader);
  const reqProbe = Math.max(8, Number(cfg.max_probe_sectors) || 64);
  const headCount = Math.min(nMax > nStride ? nMax : nStride, reqProbe);
  if (headCount <= 0) return null;

  const boundaryLen = nMax > nStride ? Math.min(2, nMax - nStride) : 0;
  const [raw, boundaryRaw] = await Promise.all([
    discReader.readRawSectors(entry.absLba, headCount),
    boundaryLen > 0
      ? discReader.readRawSectors(entry.absLba + nStride, boundaryLen).catch(() => null)
      : Promise.resolve(null),
  ]);

  let nSec = nStride;
  if (boundaryRaw && boundaryLen > 0) {
    const firstDv = new DataView(raw.buffer, raw.byteOffset + discReader.userOffset, 32);
    const firstIsVideo = isStrVideoPayload(firstDv);
    const firstW = firstIsVideo ? firstDv.getUint16(16, true) : 0;
    const firstH = firstIsVideo ? firstDv.getUint16(18, true) : 0;
    for (let i = 0; i < boundaryLen; i++) {
      const base = i * discReader.sectorRaw;
      const submode = boundaryRaw[base + discReader.subhdrOffset + 2];
      const dv = new DataView(boundaryRaw.buffer, boundaryRaw.byteOffset + base + discReader.userOffset, 32);
      if (isStrAudioSubheader(submode)) {
        nSec = nMax;
        break;
      }
      if (isStrVideoPayload(dv)) {
        const frameNo = dv.getUint32(8, true);
        const w = dv.getUint16(16, true);
        const h = dv.getUint16(18, true);
        const isContinuation = (nStride <= 16 || frameNo > 1)
          && (!firstW || !w || (w === firstW && h === firstH));
        if (isContinuation) {
          nSec = nMax;
          break;
        }
      }
    }
  }

  const maxProbe = Math.min(nSec, headCount);
  let width = 0;
  let height = 0;
  let videoSectorsSample = 0;
  let audioSectorsSample = 0;
  let audioCoding = null;
  let firstFrameChunks = 0;
  const sampledFrames = new Set();
  const sampledAudioChannels = new Set();

  for (let i = 0; i < maxProbe; i++) {
    const base = i * discReader.sectorRaw;
    const subChannel = raw[base + discReader.subhdrOffset + 1];
    const submode = raw[base + discReader.subhdrOffset + 2];
    const codingInfo = raw[base + discReader.subhdrOffset + 3];
    const userOff = base + discReader.userOffset;
    const dv = new DataView(raw.buffer, raw.byteOffset + userOff, 32);

    if (isStrAudioSubheader(submode)) {
      audioSectorsSample++;
      sampledAudioChannels.add(subChannel);
      if (audioCoding === null) audioCoding = codingInfo;
      continue;
    }

    if (isStrVideoPayload(dv)) {
      videoSectorsSample++;
      const chunkCount = dv.getUint16(6, true);
      const frameNo = dv.getUint32(8, true);
      const w = dv.getUint16(16, true);
      const h = dv.getUint16(18, true);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
      if (!firstFrameChunks && chunkCount > 0) firstFrameChunks = chunkCount;
      sampledFrames.add(frameNo);
    }
  }

  const audioChannels = audioCoding !== null ? ((audioCoding & 0x03) === 1 ? 2 : 1) : 0;
  const audioSampleRate = audioCoding !== null ? ((audioCoding & 0x0C) === 4 ? 18900 : 37800) : 0;
  const audioChannelIds = [...sampledAudioChannels].sort((a, b) => a - b);
  const audioStreamCount = Math.max(1, audioChannelIds.length);
  const isAudioOnly = videoSectorsSample === 0 && audioSectorsSample > 0;
  const fps = Number(cfg.video_fps) > 0 ? Number(cfg.video_fps) : 15;
  const estVideoSectors = Math.round((videoSectorsSample / maxProbe) * nSec);
  const estAudioSectors = Math.round((audioSectorsSample / maxProbe) * nSec);
  const estAudioPerStream = Math.round(estAudioSectors / audioStreamCount);
  const estFrames = firstFrameChunks > 0
    ? Math.max(sampledFrames.size, Math.round(estVideoSectors / firstFrameChunks))
    : Math.max(sampledFrames.size, Math.round((sampledFrames.size / maxProbe) * nSec));
  const videoDur = estFrames > 0 ? estFrames / fps : 0;
  const samplesPerSec = audioChannels === 1 ? (18 * 8 * 28) : (18 * 4 * 28);
  const audioDur = estAudioPerStream > 0 && audioSampleRate > 0 ? (estAudioPerStream * samplesPerSec) / audioSampleRate : 0;

  return {
    path: entry.path,
    name: entry.name,
    absLba: entry.absLba,
    size: entry.size,
    sectors: nSec,
    videoSectors: estVideoSectors,
    audioSectors: estAudioSectors,
    audioChannels,
    audioSampleRate,
    audioChannelIds,
    audioStreamCount,
    isAudioOnly,
    audioDurationS: audioDur ? +audioDur.toFixed(2) : 0,
    width,
    height,
    fps,
    frameCount: estFrames,
    durationS: +(Math.max(videoDur, audioDur) || 0).toFixed(2),
    frames: null,
    fastProbe: true,
    firstAudioSec: audioSectorsSample > 0 ? 0 : -1,
    lastAudioSec: audioSectorsSample > 0 ? nSec - 1 : -1,
  };
}

/**
 * Scan a PSX .STR entry on a Mode2/2352 disc in bounded chunks (<= ~1.2 MB peak RAM),
 * index video frames & audio sectors, avoid multi-clip frameNo collisions, and infer real FPS.
 */
export async function probeStrEntry(discReader, entry, cfg = {}) {
  if (!entry) return null;
  const nSec = await resolveStrSectorCount(discReader, entry, cfg);
  if (nSec <= 0) return null;

  const framesMap = new Map();
  let width = 0;
  let height = 0;
  let videoSectors = 0;
  let audioSectors = 0;
  let audioCoding = null;
  let firstAudioSec = -1;
  let lastAudioSec = -1;
  const audioChannelSet = new Set();

  let clipIdx = 0;
  let lastFrameNo = -1;
  let lastW = 0;
  let lastH = 0;

  for (let baseSec = 0; baseSec < nSec; baseSec += PROBE_CHUNK_SECTORS) {
    const cnt = Math.min(PROBE_CHUNK_SECTORS, nSec - baseSec);
    const raw = await discReader.readRawSectors(entry.absLba + baseSec, cnt);

    for (let i = 0; i < cnt; i++) {
      const relSec = baseSec + i;
      const base = i * discReader.sectorRaw;
      const subChannel = raw[base + discReader.subhdrOffset + 1];
      const submode = raw[base + discReader.subhdrOffset + 2];
      const codingInfo = raw[base + discReader.subhdrOffset + 3];
      const userOff = base + discReader.userOffset;
      const dv = new DataView(raw.buffer, raw.byteOffset + userOff, 32);

      if (isStrAudioSubheader(submode)) {
        audioSectors++;
        audioChannelSet.add(subChannel);
        if (audioCoding === null) audioCoding = codingInfo;
        if (firstAudioSec < 0) firstAudioSec = relSec;
        lastAudioSec = relSec;
        continue;
      }

      if (isStrVideoPayload(dv)) {
        videoSectors++;
        const chunkIdx = dv.getUint16(4, true);
        const chunkCount = dv.getUint16(6, true);
        const frameNo = dv.getUint32(8, true);
        const frameBytes = dv.getUint32(12, true);
        const w = dv.getUint16(16, true);
        const h = dv.getUint16(18, true);
        if (w > 0 && h > 0) {
          width = w;
          height = h;
        }
        // Detect multi-clip resets (frameNo jumps backward or resolution changes).
        if (lastFrameNo >= 0 && (frameNo < lastFrameNo || (w > 0 && lastW > 0 && (w !== lastW || h !== lastH)))) {
          clipIdx++;
        }
        lastFrameNo = frameNo;
        if (w > 0 && h > 0) { lastW = w; lastH = h; }

        const key = `${clipIdx}:${frameNo}`;
        let fObj = framesMap.get(key);
        if (!fObj) {
          fObj = { clipIdx, frameNo, chunkCount, frameBytes, width: w, height: h, sectors: [] };
          framesMap.set(key, fObj);
        }
        fObj.sectors.push({ relSec, chunkIdx });
      }
    }
  }

  const frames = [...framesMap.values()].sort((a, b) => (a.clipIdx !== b.clipIdx ? a.clipIdx - b.clipIdx : a.frameNo - b.frameNo));
  const audioChannels = audioCoding !== null ? ((audioCoding & 0x03) === 1 ? 2 : 1) : 0;
  const audioSampleRate = audioCoding !== null ? ((audioCoding & 0x0C) === 4 ? 18900 : 37800) : 0;
  const audioChannelIds = [...audioChannelSet].sort((a, b) => a - b);
  const audioStreamCount = Math.max(1, audioChannelIds.length);
  const isAudioOnly = videoSectors === 0 && audioSectors > 0;
  const fallbackFps = Number(cfg.video_fps) > 0 ? Number(cfg.video_fps) : 15;
  const samplesPerSec = audioChannels === 1 ? (18 * 8 * 28) : (18 * 4 * 28);
  const audioDur = audioSectors > 0 && audioSampleRate > 0 ? ((audioSectors / audioStreamCount) * samplesPerSec) / audioSampleRate : 0;
  const fps = cfg.infer_fps === false ? fallbackFps : inferPsxFps(frames.length, audioDur, fallbackFps);
  const videoDur = frames.length > 0 ? frames.length / fps : 0;

  return {
    path: entry.path,
    name: entry.name,
    absLba: entry.absLba,
    size: entry.size,
    sectors: nSec,
    videoSectors,
    audioSectors,
    audioChannels,
    audioSampleRate,
    audioChannelIds,
    audioStreamCount,
    clipCount: clipIdx + 1,
    isAudioOnly,
    audioDurationS: audioDur ? +audioDur.toFixed(2) : 0,
    width,
    height,
    fps,
    frameCount: frames.length,
    durationS: +(Math.max(videoDur, audioDur) || 0).toFixed(2),
    frames,
    firstAudioSec,
    lastAudioSec,
  };
}

const STR_READ_AHEAD_SECTORS = 256; // ~600 KB window (~15-20 frames per disc read)
const strSectorWindowCache = new WeakMap(); // discReader -> WeakMap<probed, { startRel, endRel, raw, nextStart, nextPromise }>

function maybePrefetchNextWindow(discReader, probed, win, maxRel, totalSectors) {
  const winLen = win.endRel - win.startRel + 1;
  if (winLen < 16 || win.endRel + 1 >= totalSectors) return;
  if (maxRel < win.startRel + winLen * 0.6) return;
  const nextStart = win.endRel + 1;
  if (win.nextStart === nextStart && win.nextPromise) return;
  const readCount = Math.min(STR_READ_AHEAD_SECTORS, totalSectors - nextStart);
  if (readCount <= 0) return;
  win.nextStart = nextStart;
  win.nextPromise = Promise.resolve(discReader.readRawSectors(probed.absLba + nextStart, readCount))
    .then((raw) => ({ startRel: nextStart, endRel: nextStart + readCount - 1, raw, nextStart: -1, nextPromise: null }))
    .catch(() => null);
}

async function readStrSpanWithCache(discReader, probed, minRel, maxRel) {
  const spanCount = maxRel - minRel + 1;
  const totalSectors = Number(probed.sectors);
  // Only enable read-ahead on multi-frame real disc entries (preserves exact reads in single-frame unit tests).
  if (!Number.isFinite(totalSectors) || totalSectors <= 0 || !probed.frames || probed.frames.length <= 1) {
    return {
      raw: await discReader.readRawSectors(probed.absLba + minRel, spanCount),
      baseRel: minRel,
    };
  }
  let perProbed = strSectorWindowCache.get(discReader);
  if (!perProbed) {
    perProbed = new WeakMap();
    strSectorWindowCache.set(discReader, perProbed);
  }
  let win = perProbed.get(probed);
  if (!win || minRel < win.startRel || maxRel > win.endRel) {
    // Consume already-prefetched next window if it covers the requested span.
    if (win?.nextPromise && minRel >= win.nextStart) {
      const pref = await win.nextPromise;
      if (pref && minRel >= pref.startRel && maxRel <= pref.endRel) {
        win = pref;
        perProbed.set(probed, win);
        maybePrefetchNextWindow(discReader, probed, win, maxRel, totalSectors);
        return { raw: win.raw, baseRel: win.startRel };
      }
    }
    const backwardScrub = Boolean(win && minRel < win.startRel);
    const startRel = backwardScrub ? Math.max(0, minRel - 64) : Math.max(0, minRel);
    const desired = Math.max(STR_READ_AHEAD_SECTORS, maxRel - startRel + 1);
    const readCount = Math.min(desired, Math.max(maxRel - startRel + 1, totalSectors - startRel));
    const raw = await discReader.readRawSectors(probed.absLba + startRel, readCount);
    win = { startRel, endRel: startRel + readCount - 1, raw, nextStart: -1, nextPromise: null };
    perProbed.set(probed, win);
  }
  maybePrefetchNextWindow(discReader, probed, win, maxRel, totalSectors);
  return { raw: win.raw, baseRel: win.startRel };
}

/**
 * Reassemble a single video frame's MDEC BS bitstream from a Mode2 .STR disc entry.
 */
export async function readStrFrameBitstream(discReader, probed, frameIndex) {
  if (!probed || !probed.frames?.length) return null;
  const idx = Math.max(0, Math.min(probed.frames.length - 1, frameIndex | 0));
  const f = probed.frames[idx];
  if (!f || !f.sectors.length) return null;

  let minRel = f.sectors[0].relSec;
  let maxRel = minRel;
  for (let i = 1; i < f.sectors.length; i++) {
    const r = f.sectors[i].relSec;
    if (r < minRel) minRel = r;
    if (r > maxRel) maxRel = r;
  }
  const { raw: spanRaw, baseRel } = await readStrSpanWithCache(discReader, probed, minRel, maxRel);
  const sectorRaw = discReader.sectorRaw;
  const userOff = discReader.userOffset + STR_HEADER_BYTES;

  const totalLen = Math.max(f.frameBytes, f.chunkCount * STR_VIDEO_PAYLOAD_BYTES);
  const buf = new Uint8Array(totalLen);
  for (const s of f.sectors) {
    const srcOff = (s.relSec - baseRel) * sectorRaw + userOff;
    const dstOff = s.chunkIdx * STR_VIDEO_PAYLOAD_BYTES;
    if (dstOff >= totalLen || srcOff < 0 || srcOff >= spanRaw.length) continue;
    const take = Math.min(STR_VIDEO_PAYLOAD_BYTES, totalLen - dstOff, spanRaw.length - srcOff);
    if (take > 0) buf.set(spanRaw.subarray(srcOff, srcOff + take), dstOff);
  }
  return {
    frameNo: f.frameNo,
    frameIndex: idx,
    width: f.width || probed.width,
    height: f.height || probed.height,
    bytes: f.frameBytes > 0 && f.frameBytes <= buf.length ? buf.subarray(0, f.frameBytes) : buf,
  };
}

/**
 * Decode a single .STR frame directly to RGBA using the pure-JS MDEC BS v2/v3 decoder.
 */
export async function decodeStrFrameToRgba(discReader, entryOrProbed, frameIndex = 0, cfg = {}) {
  const probed = Array.isArray(entryOrProbed?.frames)
    ? entryOrProbed
    : await probeStrEntry(discReader, entryOrProbed, cfg);
  if (!probed || !probed.frames.length) return null;

  const bs = await readStrFrameBitstream(discReader, probed, frameIndex);
  if (!bs) return null;
  const decoded = decodeMdecBsToRgba(bs.bytes, bs.width, bs.height, { strict: false });
  if (!decoded) return null;
  return {
    ...decoded,
    frameIndex: bs.frameIndex,
    frameNo: bs.frameNo,
    totalFrames: probed.frameCount,
    fps: probed.fps,
  };
}

/**
 * Fast first-frame decoder for thumbnails and instant posters without scanning the full .STR.
 * Reads only up to `maxProbeSectors` (default 64 sectors = ~150 KB).
 */
export async function decodeStrFirstFrameToRgba(discReader, entry, cfg = {}) {
  if (!entry) return null;
  const nMax = maxSafeStrSectors(entry, discReader);
  const headCount = Math.min(Math.max(1, nMax || sectorCountForEntry(entry, discReader, cfg)), Math.max(16, Number(cfg.max_probe_sectors) || 64));
  if (headCount <= 0) return null;
  const raw = await discReader.readRawSectors(entry.absLba, headCount);

  let targetFrameNo = -1;
  let width = 0;
  let height = 0;
  let chunkCount = 0;
  let frameBytes = 0;
  const chunks = [];
  for (let i = 0; i < headCount; i++) {
    const base = i * discReader.sectorRaw;
    const submode = raw[base + discReader.subhdrOffset + 2];
    if (isStrAudioSubheader(submode)) continue;
    const userOff = base + discReader.userOffset;
    const dv = new DataView(raw.buffer, raw.byteOffset + userOff, 32);
    if (!isStrVideoPayload(dv)) continue;
    const ci = dv.getUint16(4, true);
    const cc = dv.getUint16(6, true);
    const fn = dv.getUint32(8, true);
    const fb = dv.getUint32(12, true);
    const w = dv.getUint16(16, true);
    const h = dv.getUint16(18, true);
    if (targetFrameNo < 0) {
      targetFrameNo = fn;
      width = w;
      height = h;
      chunkCount = cc;
      frameBytes = fb;
    }
    if (fn !== targetFrameNo) break;
    chunks.push({ relSec: i, chunkIdx: ci });
    if (chunkCount > 0 && chunks.length >= chunkCount) break;
  }
  if (!chunks.length || !width || !height) return null;
  const totalLen = Math.max(frameBytes, (chunkCount || chunks.length) * STR_VIDEO_PAYLOAD_BYTES);
  const buf = new Uint8Array(totalLen);
  const userOff = discReader.userOffset + STR_HEADER_BYTES;
  for (const s of chunks) {
    const srcOff = s.relSec * discReader.sectorRaw + userOff;
    const dstOff = s.chunkIdx * STR_VIDEO_PAYLOAD_BYTES;
    if (dstOff >= totalLen || srcOff < 0 || srcOff >= raw.length) continue;
    const take = Math.min(STR_VIDEO_PAYLOAD_BYTES, totalLen - dstOff, raw.length - srcOff);
    if (take > 0) buf.set(raw.subarray(srcOff, srcOff + take), dstOff);
  }
  const bsBytes = frameBytes > 0 && frameBytes <= buf.length ? buf.subarray(0, frameBytes) : buf;
  const decoded = decodeMdecBsToRgba(bsBytes, width, height, { strict: false });
  if (!decoded) return null;
  return {
    ...decoded,
    frameIndex: 0,
    frameNo: targetFrameNo,
  };
}

/**
 * Decode interleaved CD-XA ADPCM audio sectors (mono or stereo, 4-bit) from a .STR entry into a WAV Blob.
 * Streams in bounded sector chunks while preserving ADPCM filter state across chunks.
 */
export async function decodeStrAudioToWavBlob(discReader, entryOrProbed, cfg = {}) {
  const probed = Array.isArray(entryOrProbed?.frames)
    ? entryOrProbed
    : await probeStrEntry(discReader, entryOrProbed, cfg);
  if (!probed || probed.audioSectors <= 0) return null;

  const channels = probed.audioChannels === 1 ? 1 : 2;
  const sampleRate = probed.audioSampleRate || 37800;
  const filterCh = Array.isArray(probed.audioChannelIds) && probed.audioChannelIds.length > 1
    ? (cfg.audio_channel ?? probed.audioChannelIds[0])
    : null;
  const startSec = probed.firstAudioSec >= 0 ? probed.firstAudioSec : 0;
  const endSec = probed.lastAudioSec >= startSec ? probed.lastAudioSec : (probed.sectors - 1);
  const spanSec = Math.max(0, Math.min(probed.sectors - startSec, endSec - startSec + 1));
  if (spanSec <= 0) return null;

  let state = null;
  const pcmParts = [];
  let totalSamples = 0;
  for (let rel = 0; rel < spanSec; rel += AUDIO_CHUNK_SECTORS) {
    const cnt = Math.min(AUDIO_CHUNK_SECTORS, spanSec - rel);
    const raw = await discReader.readRawSectors(probed.absLba + startSec + rel, cnt);
    const res = decodeXaSectors(raw, {
      sectors: cnt,
      sectorRaw: discReader.sectorRaw,
      subhdrOffset: discReader.subhdrOffset,
      channels,
      sampleRate,
      mode: 'str',
      filterCh,
      prevState: state,
    });
    state = res.state;
    if (res.pcm.length) {
      pcmParts.push(res.pcm);
      totalSamples += res.pcm.length;
    }
  }
  if (!totalSamples) return null;
  const merged = pcmParts.length === 1 ? pcmParts[0] : new Int16Array(totalSamples);
  if (pcmParts.length > 1) {
    let pos = 0;
    for (const part of pcmParts) {
      merged.set(part, pos);
      pos += part.length;
    }
  }
  return pcmToWavBlob(merged, channels, sampleRate);
}

/**
 * Read a bounded sector window of raw CD-XA audio from a probed `.STR` entry.
 * Used by incremental Web Audio streaming to avoid downloading the entire `.STR` before playback starts.
 */
export async function readStrAudioChunkRaw(discReader, entryOrProbed, relSec = 0, count = 128, cfg = {}) {
  const probed = Array.isArray(entryOrProbed?.frames)
    ? entryOrProbed
    : await probeStrEntry(discReader, entryOrProbed, cfg);
  if (!probed || probed.audioSectors <= 0) return null;

  const channels = probed.audioChannels === 1 ? 1 : 2;
  const sampleRate = probed.audioSampleRate || 37800;
  const filterCh = cfg.audio_channel !== undefined && cfg.audio_channel !== null
    ? cfg.audio_channel
    : (Array.isArray(probed.audioChannelIds) && probed.audioChannelIds.length > 1
      ? probed.audioChannelIds[0]
      : null);

  const startSec = probed.firstAudioSec >= 0 ? probed.firstAudioSec : 0;
  const endSec = probed.lastAudioSec >= startSec ? probed.lastAudioSec : (probed.sectors - 1);
  const totalSpan = Math.max(0, Math.min(probed.sectors - startSec, endSec - startSec + 1));
  if (totalSpan <= 0) return null;

  const safeRel = Math.max(0, Math.min(totalSpan, Math.floor(Number(relSec) || 0)));
  const maxReq = Math.max(1, Math.floor(Number(count) || 128));
  const cnt = Math.max(0, Math.min(maxReq, totalSpan - safeRel));
  if (cnt <= 0) {
    return {
      raw: new Uint8Array(0),
      sectors: 0,
      sectorRaw: discReader.sectorRaw,
      subhdrOffset: discReader.subhdrOffset,
      channels,
      sampleRate,
      filterCh,
      relSec: safeRel,
      nextRelSec: safeRel,
      totalSpan,
      done: true,
    };
  }

  const raw = await discReader.readRawSectors(probed.absLba + startSec + safeRel, cnt);
  const nextRelSec = safeRel + cnt;
  return {
    raw,
    sectors: cnt,
    sectorRaw: discReader.sectorRaw,
    subhdrOffset: discReader.subhdrOffset,
    channels,
    sampleRate,
    filterCh,
    relSec: safeRel,
    nextRelSec,
    totalSpan,
    done: nextRelSec >= totalSpan,
  };
}

/**
 * Shared engine-agnostic lazy `.STR` probe cache for any PS1 Mode2/2352 parser.
 * - `probe(entry, { full: false })` uses `fastProbeStrEntry()` for instant listing.
 * - `probe(entry, { full: true })` transparently upgrades cached fast-probe entries
 *   to a full sector scan on first frame/audio decode.
 */
export function createStrProber(discReader, defaultCfg = {}) {
  const cache = new Map();
  const inFlight = new Map();
  return {
    async probe(entry, { full = true, cfg = null } = {}) {
      if (!entry?.path) return null;
      const mergedCfg = cfg ? { ...defaultCfg, ...cfg } : defaultCfg;
      const cached = cache.get(entry.path);
      if (cached && (!full || !cached.fastProbe)) {
        return cached;
      }
      const key = `${entry.path}:${full ? 'full' : 'fast'}`;
      const pending = inFlight.get(key);
      if (pending) return pending;
      const task = (async () => {
        const probed = full
          ? await probeStrEntry(discReader, entry, mergedCfg)
          : await fastProbeStrEntry(discReader, entry, mergedCfg);
        if (probed) {
          const prev = cache.get(entry.path);
          if (!prev || !probed.fastProbe || prev.fastProbe) {
            cache.set(entry.path, probed);
          }
        }
        return probed || null;
      })().finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, task);
      return task;
    },
    clear() {
      cache.clear();
      inFlight.clear();
    },
  };
}
