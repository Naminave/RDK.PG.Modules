# RDK.PG.Modules

Reusable platform parsers and shared schema/validation helpers for the RDK PlayGround toolchain.

## Contents

- `core/` — Shared JSON schema (`game-config.schema.json`, schema revision `3.4`) and JavaScript/Python validators for `rdk-playground-config/v3` (`schema_version: 3` strictly; V1/V2 retired), including `experimental`, `integrity`, `embed_defaults`, `sources`, `editions`, build identities, `plotsuite`, `cli`, and `play_plot_role`.
- `psx/` — Split cleanly into:
  - `psx/common/` — Engine-agnostic Sony PS1 hardware standards (`disc/iso9660_mode2.js`, `textures/tim.js`, `audio/spu_xa.js`, `audio/midi.js`, `video/mdec.js`, `video/psx_str.js`, `input/pad.js`, `worker_codecs.js`) and the base parser plugin `psx-generic` (`psx/common/index.js`).
  - `psx/engines/warthog/` — Warthog Games engine adapter (`concat.js`, `container_tail.js`, `bot_inf.js`, `sfx_bank.js`, `warthog_3d.js`, `warthog_m3a.js`, `action_scripts.js`, `xad.js`, `index.js`).
  - `psx/engines/{3do,square,kid,luxoflux,nfs}/` — Experimental adapters (`psx-3do`, `psx-square`, `psx-kid`, `psx-luxoflux` registered as `experimental: true` in `rdk-playground-manifest.json`; `nfs/` research helpers).
  - `psx/index.js` — Thin re-export preserving the public `psx-warthog` URL (`./engines/warthog/index.js`).
- `plotsuite/` — Universal PLOTSuite adapter (`plotsuite-universal`: `PlotHeadlessSnapshot '1.0'`, `UniversalTranscriptDB '1.0'`, `PLOTThemeAdapter`, gate evaluator, teleprompter queue).
- `rdk-playground-manifest.json` — Parser discovery manifest (`version: "2.1.12"`, `schema_version: 3`, `supported_config_versions: [3]`, `supported_playground_api_versions: [2]`, runtime, `worker_codecs`, SHA-256, optional `experimental` opt-in metadata, and implemented capabilities).

`core/py/schema_loader.py` is an optional Python helper, not part of the browser runtime. Standalone callers provide the profile root explicitly.

## Scope

This directory is the local deploy bundle for reusable parser code, shared schema/validation utilities, and the parser manifest. It does not host game disc images or converted game assets.

## Licensing

No license file or license declaration is present in this repository.
