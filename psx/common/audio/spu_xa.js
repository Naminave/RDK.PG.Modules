/**
 * Hardware-standard Sony PSX SPU ADPCM + Mode2 Form 2 CD-XA ADPCM decoder and PCM->WAV encoder.
 * Single source of truth shared by psx/common/video/psx_str.js, worker_codecs.js, and engine plugins.
 * Zero DOM dependencies (browser, Web Worker, and Node safe).
 */

const SPU_F0 = [0, 60, 115, 98, 122];
const SPU_F1 = [0, 0, -52, -55, -60];
export const XA_K0 = [0, 60, 115, 98];
export const XA_K1 = [0, 0, -52, -55];

/**
 * Pure PCM (Int16Array or Float32Array) -> RIFF/WAVE ArrayBuffer encoder.
 */
export function encodeWavFromPcm(samples, channels = 1, sampleRate = 11025) {
  const numSamples = samples.length;
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = numSamples * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const ws = (o, s) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i));
  };
  ws(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  ws(8, 'WAVE');
  ws(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, 16, true);
  ws(36, 'data');
  dv.setUint32(40, dataSize, true);

  if (samples instanceof Float32Array) {
    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      dv.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      offset += 2;
    }
  } else {
    new Uint8Array(buf, 44).set(
      new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
    );
  }
  return buf;
}

export function pcmToWavBlob(samples, channels = 1, sampleRate = 11025) {
  return new Blob([encodeWavFromPcm(samples, channels, sampleRate)], { type: 'audio/wav' });
}

export function decodeSpuAdpcm(data) {
  const out = new Int16Array(Math.floor(data.length / 16) * 28);
  let s1 = 0;
  let s2 = 0;
  let wp = 0;
  for (let off = 0; off + 16 <= data.length; off += 16) {
    const hdr = data[off];
    const flags = data[off + 1];
    let shift = hdr & 0x0F;
    if (shift > 12) shift = 9;
    let filt = (hdr >> 4) & 0x07;
    if (filt > 4) filt = 0;
    const f0 = SPU_F0[filt];
    const f1 = SPU_F1[filt];
    const sh = 12 - shift;
    for (let i = 0; i < 14; i++) {
      const b = data[off + 2 + i];
      for (const rawNib of [b & 0x0F, (b >> 4) & 0x0F]) {
        const nib = rawNib >= 8 ? rawNib - 16 : rawNib;
        let v = (nib << sh) + ((s1 * f0 + s2 * f1 + 32) >> 6);
        if (v > 32767) v = 32767;
        else if (v < -32768) v = -32768;
        out[wp++] = v;
        s2 = s1;
        s1 = v;
      }
    }
    if (flags & 0x01) break;
  }
  return out.subarray(0, wp);
}

/**
 * Unified pure Mode2 Form 2 CD-XA ADPCM sector decoder (mono or stereo, 4-bit).
 * Supports both standalone XA tracks (`mode: 'xa'`) and interleaved .STR audio (`mode: 'str'`).
 * Preserves filter state across streaming calls via `prevState`.
 */
export function decodeXaSectors(rawInput, {
  sectors = 0,
  sectorRaw = 2352,
  subhdrOffset = 16,
  channels = 2,
  sampleRate = 37800,
  mode = 'xa',
  filterFileNo = 1,
  filterCh = null,
  prevState = null,
} = {}) {
  const raw = rawInput instanceof Uint8Array
    ? rawInput
    : new Uint8Array(rawInput);
  const nSec = sectors > 0 ? Math.min(sectors, Math.floor(raw.length / sectorRaw)) : Math.floor(raw.length / sectorRaw);
  const chCount = channels === 1 ? 1 : 2;
  const secCap = chCount === 2 ? (18 * 4 * 28 * 2) : (18 * 8 * 28);
  let s1l = prevState?.s1l ?? 0;
  let s2l = prevState?.s2l ?? 0;
  let s1r = prevState?.s1r ?? 0;
  let s2r = prevState?.s2r ?? 0;

  // Single pre-allocated output buffer avoids creating thousands of small per-sector Int16Arrays.
  const pcm = new Int16Array(nSec * secCap);
  let wp = 0;

  for (let i = 0; i < nSec; i++) {
    const off = i * sectorRaw + subhdrOffset;
    if (off + 8 + 18 * 128 > raw.length) break;
    const fileNo = raw[off];
    const ch = raw[off + 1];
    const submode = raw[off + 2];
    const codingInfo = raw[off + 3];

    if (mode === 'str') {
      // CD-XA ADPCM audio sector inside .STR: Form2 audio (0x04) set, Data (0x08) clear
      // (covers both 0x64 realtime and 0x24 Form2 audio sectors).
      if ((submode & 0x04) === 0 || (submode & 0x08) !== 0) continue;
      if (filterCh !== null && ch !== filterCh) continue;
    } else {
      if (filterFileNo !== null && fileNo !== filterFileNo) continue;
      if (filterCh !== null && ch !== filterCh) continue;
      const isXaAdpcmCod = codingInfo === 0x00 || codingInfo === 0x01 || codingInfo === 0x04 || codingInfo === 0x05;
      if ((submode & 0x04) === 0 || !isXaAdpcmCod) continue;
    }

    if (chCount === 2) {
      for (let sg = 0; sg < 18; sg++) {
        const sgOff = off + 8 + sg * 128;
        for (let pair = 0; pair < 4; pair++) {
          const hl = raw[sgOff + 4 + pair * 2];
          const hr = raw[sgOff + 4 + pair * 2 + 1];
          let rl = hl & 0x0F;
          if (rl > 12) rl = 9;
          let rr = hr & 0x0F;
          if (rr > 12) rr = 9;
          const k0l = XA_K0[(hl >> 4) & 3];
          const k1l = XA_K1[(hl >> 4) & 3];
          const k0r = XA_K0[(hr >> 4) & 3];
          const k1r = XA_K1[(hr >> 4) & 3];
          const shl = 12 - rl;
          const shr = 12 - rr;
          const dOff = sgOff + 16 + pair;
          for (let w = 0; w < 28; w++) {
            const b = raw[dOff + w * 4];
            let nl = b & 0x0F;
            if (nl >= 8) nl -= 16;
            let nr = (b >> 4) & 0x0F;
            if (nr >= 8) nr -= 16;
            let vl = (nl << shl) + ((s1l * k0l + s2l * k1l + 32) >> 6);
            if (vl > 32767) vl = 32767;
            else if (vl < -32768) vl = -32768;
            s2l = s1l;
            s1l = vl;
            let vr = (nr << shr) + ((s1r * k0r + s2r * k1r + 32) >> 6);
            if (vr > 32767) vr = 32767;
            else if (vr < -32768) vr = -32768;
            s2r = s1r;
            s1r = vr;
            pcm[wp++] = vl;
            pcm[wp++] = vr;
          }
        }
      }
    } else {
      // Mono 4-bit CD-XA ADPCM: 8 sound units per sound group (28 samples/unit).
      for (let sg = 0; sg < 18; sg++) {
        const sgOff = off + 8 + sg * 128;
        for (let su = 0; su < 8; su++) {
          const h = raw[sgOff + 4 + su];
          let r = h & 0x0F;
          if (r > 12) r = 9;
          const k0 = XA_K0[(h >> 4) & 3];
          const k1 = XA_K1[(h >> 4) & 3];
          const sh = 12 - r;
          const byteCol = su >> 1;
          const hiNib = (su & 1) !== 0;
          const dOff = sgOff + 16 + byteCol;
          for (let w = 0; w < 28; w++) {
            const b = raw[dOff + w * 4];
            let n = hiNib ? ((b >> 4) & 0x0F) : (b & 0x0F);
            if (n >= 8) n -= 16;
            let v = (n << sh) + ((s1l * k0 + s2l * k1 + 32) >> 6);
            if (v > 32767) v = 32767;
            else if (v < -32768) v = -32768;
            s2l = s1l;
            s1l = v;
            pcm[wp++] = v;
          }
        }
      }
    }
  }

  // Exact-sized buffer via slice() when partially filled so transferable pcm.buffer never carries trailing silence.
  const finalPcm = wp === pcm.length ? pcm : pcm.slice(0, wp);

  return {
    pcm: finalPcm,
    frames: Math.floor(wp / chCount),
    channels: chCount,
    sampleRate,
    state: { s1l, s2l, s1r, s2r },
  };
}

function maxSafeXaSectors(entry, discReader) {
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

export async function resolveXaSectorCount(discReader, xaEntry, cfg = {}) {
  const stride = cfg.form2_stride ?? discReader.form2Stride ?? 2336;
  const nStride = Math.floor(xaEntry.size / stride);
  const nMax = maxSafeXaSectors(xaEntry, discReader);
  if (nStride <= 0 || nMax <= nStride) return nStride;
  try {
    const probeLen = Math.min(16, nMax - nStride);
    const raw = await discReader.readRawSectors(xaEntry.absLba + nStride, probeLen);
    for (let i = 0; i < probeLen; i++) {
      const off = i * discReader.sectorRaw + discReader.subhdrOffset;
      const fileNo = raw[off];
      const ch = raw[off + 1];
      const sub = raw[off + 2];
      const cod = raw[off + 3];
      const isXaAdpcmCod = cod === 0x00 || cod === 0x01 || cod === 0x04 || cod === 0x05;
      if (fileNo === 1 && ch <= 31 && (sub & 0x04) !== 0 && isXaAdpcmCod) {
        return nMax;
      }
    }
  } catch { /* fall back to conservative nStride */ }
  return nStride;
}

export async function scanXaTracks(discReader, xaEntry, cfg = {}) {
  if (!xaEntry) return [];
  const defaultRate = cfg.sample_rate ?? 37800;
  const minCh = cfg.min_channel ?? 0;
  const maxCh = cfg.max_channel ?? 31;
  const explicitFileNo = cfg.filter_file_no !== undefined ? cfg.filter_file_no : null;
  const targetFileNo = explicitFileNo === null ? 1 : explicitFileNo;
  const nSec = await resolveXaSectorCount(discReader, xaEntry, cfg);
  const chunkSec = Math.max(1024, Number(cfg.scan_chunk_sectors) || 4096);

  const scanPass = async (fileFilter) => {
    const tracksByKey = new Map();
    const active = new Map();
    for (let base = 0; base < nSec; base += chunkSec) {
      const cnt = Math.min(chunkSec, nSec - base);
      const raw = await discReader.readRawSectors(xaEntry.absLba + base, cnt);
      for (let i = 0; i < cnt; i++) {
        const s = base + i;
        const off = i * discReader.sectorRaw + discReader.subhdrOffset;
        const fileNo = raw[off];
        const ch = raw[off + 1];
        const sub = raw[off + 2];
        const cod = raw[off + 3];
        if ((fileFilter !== null && fileNo !== fileFilter) || ch < minCh || ch > maxCh) continue;
        // Standard Sony CD-XA ADPCM coding bytes: 0x00 (37.8k mono), 0x01 (37.8k stereo), 0x04 (18.9k mono), 0x05 (18.9k stereo)
        const isXaAdpcmCod = cod === 0x00 || cod === 0x01 || cod === 0x04 || cod === 0x05;
        const isAudio = (sub & 0x04) !== 0 && isXaAdpcmCod;
        const mapKey = fileFilter === null ? `${fileNo}:${ch}` : `${ch}`;
        if (isAudio) {
          if (!active.has(mapKey)) {
            const channels = (cod & 0x01) ? 2 : 1;
            const sampleRate = (cod & 0x04) ? 18900 : defaultRate;
            const arr = { fileNo, ch, startSec: s, endSec: s, sectors: 0, nonZero: false, channels, sampleRate, cod };
            active.set(mapKey, arr);
            if (!tracksByKey.has(mapKey)) tracksByKey.set(mapKey, []);
            tracksByKey.get(mapKey).push(arr);
          }
          const cur = active.get(mapKey);
          cur.endSec = s;
          cur.sectors++;
          if (!cur.nonZero) {
            outerSg: for (let sg = 0; sg < 18; sg += 3) {
              const sgData = off + 8 + sg * 128 + 16;
              for (let k = 0; k < 112; k += 8) {
                if (raw[sgData + k] !== 0) {
                  cur.nonZero = true;
                  break outerSg;
                }
              }
            }
          }
        } else if (sub & 0x80) {
          active.delete(mapKey);
        }
      }
    }
    const tracks = [];
    const sortedKeys = [...tracksByKey.keys()].sort((a, b) => {
      const [af, ac] = a.includes(':') ? a.split(':').map(Number) : [targetFileNo, Number(a)];
      const [bf, bc] = b.includes(':') ? b.split(':').map(Number) : [targetFileNo, Number(b)];
      return af !== bf ? af - bf : ac - bc;
    });
    for (const key of sortedKeys) {
      let ti = 1;
      for (const tr of tracksByKey.get(key)) {
        if (tr.sectors < 4 || !tr.nonZero) continue;
        const samplesPerSec = tr.channels === 1 ? (18 * 8 * 28) : (18 * 4 * 28);
        tracks.push({
          ...tr,
          track: ti++,
          absLba: xaEntry.absLba,
          sourcePath: xaEntry.path || xaEntry.name,
          durationS: +((tr.sectors * samplesPerSec) / tr.sampleRate).toFixed(2),
        });
      }
    }
    return tracks;
  };

  let tracks = await scanPass(targetFileNo);
  // Fallback: some Square/Namco/Konami discs pack XA tracks under fileNo=0 (or other values) instead of 1.
  if (!tracks.length && explicitFileNo === null) {
    tracks = await scanPass(null);
  }
  return tracks;
}

export async function decodeXaTrackToWavBlob(discReader, track, cfg = {}) {
  const channels = track.channels === 1 ? 1 : 2;
  const rate = track.sampleRate ?? cfg.sample_rate ?? 37800;
  const nSpan = track.endSec - track.startSec + 1;
  const chunkSec = 1024;
  let state = null;
  let totalSamples = 0;
  const pcmChunks = [];
  for (let rel = 0; rel < nSpan; rel += chunkSec) {
    const cnt = Math.min(chunkSec, nSpan - rel);
    const raw = await discReader.readRawSectors(track.absLba + track.startSec + rel, cnt);
    const res = decodeXaSectors(raw, {
      sectors: cnt,
      sectorRaw: discReader.sectorRaw,
      subhdrOffset: discReader.subhdrOffset,
      channels,
      sampleRate: rate,
      mode: 'xa',
      filterFileNo: track.fileNo ?? 1,
      filterCh: track.ch,
      prevState: state,
    });
    state = res.state;
    if (res.pcm.length) {
      pcmChunks.push(res.pcm);
      totalSamples += res.pcm.length;
    }
  }
  const merged = new Int16Array(totalSamples);
  let p = 0;
  for (const c of pcmChunks) {
    merged.set(c, p);
    p += c.length;
  }
  return pcmToWavBlob(merged, channels, rate);
}

/**
 * Shared engine-agnostic cached CD-XA track scanner for any PS1 Mode2/2352 parser.
 * Avoids re-reading tens/hundreds of MB of `.XA` sectors when switching tabs or re-scanning.
 */
export function createCachedXaScanner(discReader, defaultCfg = {}) {
  const cache = new Map();
  return {
    async scan(xaEntries, cfg = null) {
      const list = Array.isArray(xaEntries) ? xaEntries.filter(Boolean) : (xaEntries ? [xaEntries] : []);
      if (!list.length) return [];
      const key = list.map((e) => `${e.path || e.name}:${e.absLba}:${e.size}`).join('|');
      if (cache.has(key)) return [...cache.get(key)];
      const mergedCfg = cfg ? { ...defaultCfg, ...cfg } : defaultCfg;
      const all = [];
      for (const xe of list) {
        const found = await scanXaTracks(discReader, xe, mergedCfg);
        for (const tr of found) all.push(tr);
      }
      cache.set(key, all);
      return [...all];
    },
    clear() {
      cache.clear();
    },
  };
}
