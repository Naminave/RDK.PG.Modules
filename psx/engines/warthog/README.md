# `psx-warthog` — Warthog Games Engine Adapter

Adaptador estable sobre [`../../common/`](../../README.md) para títulos PS1 de Warthog Games.

```text
warthog/
├── README.md
├── index.js              # Mount/sesión Warthog + hooks neutrales 3D/2D/audio
├── concat.js             # Contenedores Concat + packed S3D (${PACK}/${ORDINAL})
├── container_tail.js     # Colas CONGAME*: VRAM (256 KiB), ONE512/ONE y .WEC
├── bot_inf.js            # Atlas sprites .BOT/.INF headless y animaciones
├── sfx_bank.js           # Bancos SPU SFXCSGD
├── warthog_3d.js         # .S3D (FT3/FT4/GT3/GT4), .M3D, .VCT, .M3A, .WEC
├── warthog_m3a.js        # Patches faciales, FT4 UV, expression_tables, autoBlink
├── action_scripts.js     # Tablas action_scripts en overlays regionales
└── xad.js                # Tablas 64 B TRACKINF.XAD / MUSIC1.XAD
```
