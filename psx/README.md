# PSX PlayGround Parsers (`psx-generic` & `psx-warthog`)

Reusable PSX parser architecture split strictly into hardware-standard Sony PS1 primitives (`common/`) and engine-specific adapters (`engines/<engine>/`).

## Layout

### `common/` (Engine-agnostic Sony PS1 standards — `psx-generic`)
- `disc/iso9660_mode2.js` — Mode2/2352 reading, ISO9660 PVD/root-directory traversal, `SYSTEM.CNF` boot-ID detection, and generic EXE pointer-table discovery.
- `textures/tim.js` — Standard TIM pmodes 0–3, RAW/BGR555, and CLUT lookup.
- `audio/spu_xa.js` — Single source of truth for SPU ADPCM, unified mono/stereo Mode2 Form 2 CD-XA ADPCM (`decodeXaSectors` with single-buffer allocation, exact-size `slice()` return, and `0x24`/`0x64` audio submode handling), `.XAR`/`.XA` track scanning (with fallback beyond `fileNo = 1`), and pure PCM → RIFF/WAVE encoding (`encodeWavFromPcm`, `pcmToWavBlob`).
- `video/mdec.js` — Pure-JS PS1 MDEC Bitstream v2/v3 (`0x3800`) decoding to RGBA or zero-copy planar `I420` (`Float32Array` AC scratch buffer preserves fractional `qscale` precision; `probeAndDecodeBs` measures syntax before decoding once; reusable `outRgba`/`outI420`; `HalfwordBitReader.eofConsumed()`).
- `video/mdec_transcode.js` — Zero-IDCT DCT-domain PS1 MDEC BS v2/v3 → Baseline JPEG (JFIF) transcoder with cached DQT tables, DC category clamping (`<= 11`), stale macroblock zeroing on truncated frames (`!ok`), and optional `{ copy: false }`.
- `video/psx_str.js` — Pure-JS Mode2/2352 `.STR` demuxing/decoding reusing `mdec.js` and `spu_xa.js` (chunked `512`-sector scanning, multi-clip `frameNo` reset tracking, `0x24`/`0x64` Form2 audio, audio-based `inferPsxFps`, `decodeStrFirstFrameToRgba`, chunked audio decoding, and read-ahead window prefetching at 60% with backward-scrub margin).
- `input/pad.js` — Fixed-stride binary controller-demo parsing, `PSX_BUTTON_BITS`, and PS1 button-mask formatting.
- `worker_codecs.js` — Zero-DOM worker codec bridge dynamically imported by `RDK.PG/core/workers/mediaWorker.js` (`decodeMdecBs`, `decodeMdecBsI420`, `transcodeMdecBsJpeg`, `decodeXaSectors`, `encodeWavFromPcm`).
- `index.js` — Exports `psxGenericParser` (`id: 'psx-generic'`, `api_version: 1`, `platform: 'psx'`) supporting ISO9660 + TIM + RAW + XA + STR + BS + pad input without any engine-specific containers.

### `engines/` (Engine / middleware adapters)
See [`engines/README.md`](engines/README.md) for the registered engine adapters (`warthog`, `3do`, `square`, `kid`, `luxoflux`, `nfs`) and each adapter's file tree.

### `engines/warthog/` (summary — full tree in [`engines/warthog/README.md`](engines/warthog/README.md))
- `concat.js` — Concat payload/checksum validation, chunk unpacking (`TIM`, `BS` v2/v3, `S3D`, `M3D`, `VCT`, `M3A`), and `tailOffset`/`tail` tracking.
- `bot_inf.js` — Warthog BOT+INF 4/8-bit sprite atlas decoder.
- `sfx_bank.js` — Warthog `SFXCSGD` SPU bank decoder reusing `common/audio/spu_xa.js`.
- `warthog_3d.js` — `.S3D`, bone-major `.M3D`, `.VCT`, `.WEC`, and `.M3A` triangle/quad parsers.
- `warthog_m3a.js` — Pure DOM-free animation helpers (`shouldAdvanceModelAnimation`, `buildM3AFramePatches`, `buildS3DFramePatches`, `resolveActorExpressionTable`, `getActorExpressions`, `resolveExpressionFrame`, `resolveAutoBlinkFrame`).
- `action_scripts.js` — Indexed action-table reading from an overlay and ordered body-pose extraction.
- `xad.js` — Fixed-size 64-byte `.XAD` XA metadata table parser (`parseXadTable`).
- `container_tail.js` — Packed container tail parser (`parseContainerTail`: 8x32 KiB VRAM TPAGE blocks, sprite atlas, sprite index table, and trailing `.WEC` stream).
- `index.js` — Exports `psxWarthogParser` exposing `workerCodecsUrl`, packed `.S3D` indexing (`${PACK}/${ORDINAL}`), `.XAD`, container tails, headless sprite animations (`listSpriteAnimations`/`getSpriteAnimation`), and all neutral animation/input session hooks.

### `index.js`
Thin re-export of `./engines/warthog/index.js` preserving the public GitHub Pages entrypoint URL (`https://naminave.github.io/RDK.PG.Modules/psx/index.js`).

## Profile references

- [Tom and Jerry in House Trap](../../RDK.PG.Configs/psx/tom_and_jerry_house_trap/README.md) (`psx-warthog`)
- [Tiny Toon Adventures: Plucky's Big Adventure](../../RDK.PG.Configs/psx/tiny_toon_pluckys_big_adventure/README.md) (`psx-warthog`)

## Boundaries

- `.XAD` metadata tables are parsed by `xad.js` (`listXadTables`/`getXadTable`); `.XAR`/`.XA` audio tracks are still scanned directly from Mode2 Form2 subheaders.
- BOT+INF decoding runs headless in `bot_inf.js` and exposes frame bounds (`frames`) and multi-frame sprite animations (`buildSpriteSheetAnimation`, `listSpriteAnimations`, `getSpriteAnimation`, `spriteAnim`) consumed by `RDK.PG` (`viewport2d.js`, lightbox, and `embed.html`) via `normalizeSpriteAnimation()`.
- `.STR` playback uses canvas, play/pause, frame scrubbing, and optional WAV audio; it does not mux MP4 or invoke `ffmpeg`.
- Zero static imports from `RDK.PG/` into `RDK.PG.Modules/` (worker codecs load dynamically via `session.workerCodecsUrl`).

## Licensing

No license file or license declaration is present in this repository.
