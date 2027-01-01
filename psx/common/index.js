/**
 * Engine-agnostic Sony PlayStation (PSX) base parser plugin for RDK.PG.
 * Mounts any standard Mode2/2352 ISO9660 disc using only hardware-standard PS1 formats:
 * ISO9660 filesystem, TIM/RAW textures, CD-XA ADPCM audio, MDEC .STR FMV, .BS stills, and pad input.
 * Zero engine-specific containers or geometry assumptions.
 */
import { Mode2DiscReader } from './disc/iso9660_mode2.js';
import { decodeTimToCanvas, decodeRawToCanvas, decodeRawIndexedToCanvas } from './textures/tim.js';
import { createCachedXaScanner, decodeXaTrackToWavBlob, pcmToWavBlob } from './audio/spu_xa.js';
import { probeAndDecodeBs, parseBsHeader } from './video/mdec.js';
import { createStrProber, readStrFrameBitstream, decodeStrFirstFrameToRgba, decodeStrFrameToRgba, decodeStrAudioToWavBlob, readStrAudioChunkRaw } from './video/psx_str.js';

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}
import { parseDemoInput, formatPsxButtons } from './input/pad.js';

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

function normalizePath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/^\\+/, '').toUpperCase();
}

export const psxGenericParser = {
  id: 'psx-generic',
  version: '2.0.7',
  api_version: 1,
  platform: 'psx',

  canMount(file, config) {
    return Boolean(file && file.size >= 2352 * 32 && config && config.platform === 'psx');
  },

  async mount(file, config = {}) {
    const discCfg = config?.disc || {};
    const disc = new Mode2DiscReader(file, discCfg);
    await disc.mountIso({ recursive: true });

    const entries = [...disc.isoFiles.entries()].map(([name, info]) => ({
      path: name,
      name,
      absLba: info.lba,
      size: info.size,
      form2: name.endsWith('.XA') || name.endsWith('.XAR') || name.endsWith('.STR'),
    }));
    const byPath = new Map(entries.map((e) => [normalizePath(e.path), e]));
    const matchedRegion = Object.entries(config.regions || {}).find(([, r]) => (r.exe || '').toUpperCase() === disc.exeName);
    disc.region = matchedRegion ? matchedRegion[0] : 'UNKNOWN';

    const strProber = createStrProber(disc, {
      form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
      video_fps: config.ui_and_video?.video_fps ?? 15,
    });
    const xaScanner = createCachedXaScanner(disc, config.audio?.xa || {});
    let bsListCache = null;
    let disposed = false;
    const workerCodecsUrl = new URL('./worker_codecs.js', import.meta.url).href;

    const assertActive = () => {
      if (disposed) throw new Error(`[${psxGenericParser.id}] Session has been disposed.`);
    };
    const readEntry = async (entry) => {
      assertActive();
      return disc.readUserData(entry.absLba, entry.size);
    };
    const findBySuffix = (s) => {
      const upper = String(s || '').toUpperCase();
      return entries.filter((e) => e.path.toUpperCase().endsWith(upper));
    };
    const videoCfgFor = () => ({
      form2_stride: config.audio?.xa?.form2_stride ?? disc.form2Stride,
      video_fps: config.ui_and_video?.video_fps ?? 15,
    });
    const probeVideo = async (video, { full = true } = {}) => {
      const key = typeof video === 'string' ? video : video?.path;
      if (!key) return null;
      const rec = byPath.get(normalizePath(key));
      if (!rec) return null;
      return strProber.probe(rec, { full, cfg: videoCfgFor() });
    };

    const listResources = () => {
      assertActive();
      return entries.map((e) => ({ path: e.path, name: e.name, absLba: e.absLba, size: e.size }));
    };
    const readResource = async (relPath) => {
      assertActive();
      const rec = byPath.get(normalizePath(relPath));
      return rec ? readEntry(rec) : null;
    };
    const listVideos = async () => {
      assertActive();
      const uiCfg = config.ui_and_video || {};
      const seen = new Set();
      const candidates = [];
      for (const p of (Array.isArray(uiCfg.videos) ? uiCfg.videos : [])) {
        const rec = byPath.get(normalizePath(p));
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
      const probed = await mapLimit(candidates, 6, (rec) => probeVideo(rec, { full: false }));
      return probed.filter((p) => p && !p.isAudioOnly && p.frameCount > 0);
    };
    const decodeVideoFirstFrame = async (video) => {
      assertActive();
      const key = typeof video === 'string' ? video : video?.path;
      const rec = key ? byPath.get(normalizePath(key)) : null;
      if (!rec) return null;
      const decoded = await decodeStrFirstFrameToRgba(disc, rec, videoCfgFor());
      if (!decoded) return null;
      const meta = await strProber.probe(rec, { full: false, cfg: videoCfgFor() });
      return {
        ...decoded,
        totalFrames: meta?.frameCount || 1,
        fps: meta?.fps || 15,
        canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height),
      };
    };
    const decodeVideoFrame = async (video, frameIdx = 0) => {
      assertActive();
      const probed = await probeVideo(video);
      if (!probed) return null;
      const decoded = await decodeStrFrameToRgba(disc, probed, frameIdx, videoCfgFor());
      if (!decoded) return null;
      return { ...decoded, canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height) };
    };
    const readVideoFrameBytes = async (video, frameIdx = 0) => {
      assertActive();
      const probed = await probeVideo(video);
      if (!probed || !probed.frames.length) return null;
      const bs = await readStrFrameBitstream(disc, probed, frameIdx);
      return bs ? { ...bs, totalFrames: probed.frameCount, fps: probed.fps } : null;
    };
    const readVideoAudioRaw = async (video) => {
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
    };
    const readVideoAudioChunk = async (video, relSec = 0, count = 128, opts = {}) => {
      assertActive();
      const probed = await probeVideo(video);
      if (!probed || probed.audioSectors <= 0) return null;
      const cfg = opts?.filterCh !== undefined && opts?.filterCh !== null
        ? { ...videoCfgFor(), audio_channel: opts.filterCh }
        : videoCfgFor();
      return readStrAudioChunkRaw(disc, probed, relSec, count, cfg);
    };
    const decodeVideoAudioToWavBlob = async (video, opts = {}) => {
      assertActive();
      const probed = await probeVideo(video);
      const cfg = opts?.filterCh !== undefined && opts?.filterCh !== null
        ? { ...videoCfgFor(), audio_channel: opts.filterCh }
        : videoCfgFor();
      return probed && probed.audioSectors > 0 ? decodeStrAudioToWavBlob(disc, probed, cfg) : null;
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
      for (const rel of (uiCfg.bs_files || [])) await addStandalone(byPath.get(normalizePath(rel)));
      for (const rec of findBySuffix('.BS')) await addStandalone(rec);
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
      return { ...decoded, canvas: rgbaToCanvas(decoded.rgba, decoded.width, decoded.height) };
    };

    const loadImages = async () => {
      assertActive();
      const items = [];
      for (const t of findBySuffix('.TIM')) {
        const res = decodeTimToCanvas(await readEntry(t));
        if (res) items.push({ kind: 'tim', name: t.name, meta: `${res.width}×${res.height} pmode=${res.pmode}`, canvas: res.canvas });
      }
      const texCfg = config.textures || {};
      for (const raw of findBySuffix('.RAW')) {
        const b = await readEntry(raw);
        if (b.length !== (texCfg.tpage_bytes ?? 32768)) continue;
        const indexedCanvas = decodeRawIndexedToCanvas(b);
        if (indexedCanvas) {
          items.push({ kind: 'raw', name: `${raw.name} indices`, meta: '256×256 4-bit indices', canvas: indexedCanvas });
        } else {
          const [w, h] = texCfg.vram_halfwords_wh || [64, 256];
          items.push({ kind: 'raw', name: `${raw.name} VRAM`, meta: `${w}×${h} BGR555`, canvas: decodeRawToCanvas(b, w, h) });
        }
      }
      return items;
    };

    const listDemoInputs = async () => {
      assertActive();
      const uiCfg = config.ui_and_video || {};
      const specs = Array.isArray(uiCfg.demo_inputs)
        ? uiCfg.demo_inputs
        : (uiCfg.demo_input?.path ? [uiCfg.demo_input] : []);
      const out = [];
      for (const spec of specs) {
        const rec = byPath.get(normalizePath(spec.path));
        if (!rec) continue;
        out.push({ path: rec.path, name: rec.name, size: rec.size, frameBytes: spec.frame_bytes ?? 6 });
      }
      return out;
    };

    const loadDemoInput = async (entry) => {
      assertActive();
      const uiCfg = config.ui_and_video || {};
      const targetPath = typeof entry === 'string' ? entry : (entry?.path || uiCfg.demo_input?.path);
      if (!targetPath) return null;
      const rec = byPath.get(normalizePath(targetPath));
      if (!rec) return null;
      const rawBytes = await readEntry(rec);
      const parsed = parseDemoInput(rawBytes, { frame_bytes: entry?.frameBytes ?? entry?.frame_bytes ?? uiCfg.demo_input?.frame_bytes ?? 6 });
      return { path: rec.path, name: rec.name, ...parsed, rawBytes, formatButtons: formatPsxButtons };
    };

    const xaEntryFor = () => {
      const configured = config.audio?.xa?.path;
      if (configured) return byPath.get(normalizePath(configured)) || null;
      return findBySuffix('.XA')[0] || findBySuffix('.XAR')[0] || null;
    };

    const listUnifiedAssets = async () => {
      assertActive();
      const assets = [];
      for (const t of findBySuffix('.TIM')) {
        assets.push({
          id: `img:${t.name}:tim`,
          kind: 'image',
          format: 'TIM',
          source: 'ISO9660',
          name: t.name,
          meta: `${t.size} B`,
          badge: 'TIM',
          role: 'play',
          ref: t,
          getThumbnail: async () => (decodeTimToCanvas(await readEntry(t))?.canvas || null),
        });
      }
      const strRecs = findBySuffix('.STR');
      const probedStr = await mapLimit(strRecs, 6, (rec) => probeVideo(rec, { full: false }));
      for (let i = 0; i < strRecs.length; i++) {
        const v = strRecs[i];
        const p = probedStr[i];
        if (p && p.isAudioOnly) {
          const chCount = Array.isArray(p.audioChannelIds) && p.audioChannelIds.length ? p.audioChannelIds.length : 1;
          const modeLabel = p.audioChannels === 1 ? 'Mono' : 'Stereo';
          const rateLabel = p.audioSampleRate || 37800;
          assets.push({
            id: `strxa:${v.path}`,
            kind: 'audio',
            format: 'XA',
            source: 'Audio',
            name: v.path,
            meta: `CD-XA audio bank · ${chCount} CH · ${modeLabel} ${rateLabel} Hz`,
            badge: '.XA STR',
            role: 'play',
            ref: { name: v.path, path: v.path, size: v.size, format: 'xa_str' },
          });
        } else if (p && !p.isAudioOnly && p.frameCount > 0) {
          const dims = p.width && p.height ? `${p.width}×${p.height} · ` : '';
          assets.push({
            id: `str:${v.path}`,
            kind: 'video',
            format: 'STR',
            source: 'ISO9660',
            name: v.name,
            meta: `${dims}${p.fps || 15} FPS · ~${p.frameCount}f`,
            badge: '.STR',
            role: 'play',
            ref: { path: v.path },
            getThumbnail: async () => (await decodeVideoFirstFrame(v))?.canvas || null,
          });
        }
      }
      for (const b of findBySuffix('.BS')) {
        assets.push({
          id: `bs:${b.path}`,
          kind: 'ui',
          format: 'BS',
          source: 'ISO9660',
          name: b.name,
          meta: `${b.size} B`,
          badge: '.BS',
          role: 'play',
          ref: b,
          getThumbnail: async () => (await decodeBsScreen(b))?.canvas || null,
        });
      }
      for (const d of await listDemoInputs()) {
        assets.push({
          id: `demo:${d.path || d.name}`,
          kind: 'script',
          format: 'INPUT',
          source: 'ISO9660',
          name: d.name || d.path,
          meta: d.frameBytes ? `Input script · ${d.frameBytes} B/frame` : 'Input script',
          badge: 'INPUT',
          subType: 'demo',
          role: 'play',
          ref: d,
        });
      }
      return assets;
    };

    return {
      parserId: psxGenericParser.id,
      workerCodecsUrl,
      summary: {
        exe: disc.exeName,
        region: disc.region,
        volumeId: disc.volumeId,
        title: config.title || disc.volumeId || 'PSX Disc',
        entryCount: entries.length,
      },
      capabilities: [
        'headless_resources',
        'unified_assets',
        'headless_export',
        'images',
        'audio_xa',
        'video_str',
        'ui_bs',
        'demo_input',
        'worker_codecs',
      ],
      listResources,
      readResource,
      listUnifiedAssets,
      exportAsset: async (assetId) => {
        assertActive();
        const raw = await readResource(String(assetId || '').replace(/^[a-z]+:/, ''));
        if (!raw) return null;
        return { mimeType: 'application/octet-stream', filename: String(assetId).split(/[\\/]/).pop() || 'resource.bin', bytes: raw };
      },
      listAssets: () => {
        assertActive();
        return {
          tims: findBySuffix('.TIM').map((t) => ({ name: t.name, path: t.path, size: t.size })),
          raws: findBySuffix('.RAW').map((r) => ({ name: r.name, path: r.path, size: r.size })),
          videos: findBySuffix('.STR').map((v) => v.path),
          bsFiles: findBySuffix('.BS').map((b) => b.path),
          xaPath: xaEntryFor()?.path || null,
        };
      },
      loadImages,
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
      pcmToWavBlob,
      scanXaTracks: async () => {
        assertActive();
        const candidates = [];
        const seen = new Set();
        const primary = xaEntryFor();
        if (primary) {
          candidates.push(primary);
          seen.add(primary.path);
        }
        for (const e of [...findBySuffix('.XA'), ...findBySuffix('.XAR')]) {
          if (!seen.has(e.path)) {
            seen.add(e.path);
            candidates.push(e);
          }
        }
        const strRecs = findBySuffix('.STR');
        const probedStr = await mapLimit(strRecs, 6, (rec) => probeVideo(rec, { full: false }));
        for (let i = 0; i < strRecs.length; i++) {
          if (probedStr[i]?.isAudioOnly && !seen.has(strRecs[i].path)) {
            seen.add(strRecs[i].path);
            candidates.push(strRecs[i]);
          }
        }
        return xaScanner.scan(candidates, config.audio?.xa);
      },
      readXaTrackRaw: async (tr, relStart = 0, count = 1024) => {
        assertActive();
        if (!tr) return null;
        const totalSpan = tr.endSec - tr.startSec + 1;
        if (relStart >= totalSpan) return null;
        const sectors = Math.min(Math.max(1, count | 0), totalSpan - relStart);
        const raw = await disc.readRawSectors(tr.absLba + tr.startSec + relStart, sectors);
        return { raw, sectors, sectorRaw: disc.sectorRaw, subhdrOffset: disc.subhdrOffset, ch: tr.ch, sampleRate: tr.sampleRate ?? config.audio?.xa?.sample_rate ?? 37800, totalSpan };
      },
      decodeXaTrackToWavBlob: async (tr) => {
        assertActive();
        return decodeXaTrackToWavBlob(disc, tr, config.audio?.xa);
      },
      readMetaText: async (relPath) => {
        assertActive();
        const rec = byPath.get(normalizePath(relPath));
        if (!rec) return '';
        const b = await readEntry(rec);
        const z = b.indexOf(0);
        return new TextDecoder('ascii').decode(z >= 0 ? b.subarray(0, z) : b);
      },
      dispose: () => {
        disposed = true;
        strProber.clear();
        xaScanner.clear();
        bsListCache = null;
      },
    };
  },
};

export default psxGenericParser;
