/**
 * 3DO Army Men PS1 `.MAP` heightfield terrain decoder (`256x256` x `u32` cells = `262,144 B`).
 * Field layout verified directly against `SARGE.EXE` (`func_8002E990`, `func_8008D4DC`, `0x8008D3DC`)
 * and validated via edge-seam MAE (`28.72 -> 16.09`) on `ACT5B.MAP`:
 *   - bits  0..5  (`cell & 0x3F`):   tile texture index (`0..63`) in matching `<MAP>.TEX` (3HEX)
 *   - bits  6..15 (`cell & 0xFFC0`): signed 10-bit heightfield (`-512..+511`, sign-extended at bit 15)
 *   - bits 16, 21, 26 (LSBs of R,G,B fields): 3-bit D4 tile rotation/flip index (`0..7`)
 *   - bits 16..30 (PS1 `ABGR1555`):  per-vertex shading color (`R=16..20`, `G=21..25`, `B=26..30`, masked `& 0x1E`)
 */

export const MAP_GRID = 256;
export const MAP_CELL_BYTES = 4;
export const MAP_FILE_BYTES = MAP_GRID * MAP_GRID * MAP_CELL_BYTES;

// Maps the 3-bit cell orientation (`b0=bit16, b1=bit21, b2=bit26`) to D4 transform flags
// (bit0=FLIP_LR, bit1=FLIP_TB, bit2=TRANSPOSE) matching `SARGE.EXE 0x8008D3DC` and ACT5B.MAP.
export const MAP_D4_FLAGS = [2, 7, 1, 4, 3, 5, 0, 6];

export function mapSignedHeight(cell) {
  // Exact sign-extension from SARGE_decomp.cpp:46782: `(cell & 0xFFC0) << 16 >> 16` then `>> 6`.
  return ((cell & 0xFFC0) << 16 >> 16) >> 6;
}

export function mapTileRotationIndex(cell) {
  return ((cell >>> 16) & 1) | (((cell >>> 21) & 1) << 1) | (((cell >>> 26) & 1) << 2);
}

function rotatedTileUvs(rotIdx) {
  const d4 = MAP_D4_FLAGS[rotIdx & 7];
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  return corners.map(([du, dv]) => {
    let u = du;
    let v = dv;
    if (d4 & 2) v = 1 - v;
    if (d4 & 1) u = 1 - u;
    if (d4 & 4) {
      const t = u;
      u = v;
      v = t;
    }
    return [u, 1 - v]; // flipY=true in Three.js CanvasTexture
  });
}

/**
 * Decode a 262,144-byte `.MAP` file into a PlayGround WEC-compatible level object
 * with one textured floor bucket per used tile index (plus optional vertex-color fallback
 * when no matching `.TEX` is available).
 */
export function buildMapWecLevel(levelName, mapBytes, textures, texSlotBase, { step = 1, heightScale = 0.5, cellScale = 8 } = {}) {
  if (!mapBytes || mapBytes.length < MAP_FILE_BYTES) return null;
  const dv = new DataView(mapBytes.buffer, mapBytes.byteOffset, mapBytes.byteLength);
  const s = Math.max(1, Math.min(8, step | 0));
  const cols = Math.floor(MAP_GRID / s);
  const rows = Math.floor(MAP_GRID / s);
  const hasTextures = Array.isArray(textures) && textures.length > 0;
  const halfExtent = (MAP_GRID * cellScale) * 0.5;
  const uvTable = Array.from({ length: 8 }, (_, r) => rotatedTileUvs(r));

  const cellAt = (gx, gz) => {
    const cx = Math.min(MAP_GRID - 1, gx);
    const cz = Math.min(MAP_GRID - 1, gz);
    return dv.getUint32((cz * MAP_GRID + cx) * 4, true);
  };
  const posOf = (gx, gz, hRaw) => [
    gx * cellScale - halfExtent,
    hRaw * heightScale,
    gz * cellScale - halfExtent,
  ];
  const colorOf = (cell) => [
    (((cell >>> 16) & 0x1E) * 255 / 31) / 255.0,
    (((cell >>> 21) & 0x1E) * 255 / 31) / 255.0,
    (((cell >>> 26) & 0x1E) * 255 / 31) / 255.0,
  ];

  // Bucket quads by tile index when textures exist; otherwise single vertex-colored floor.
  const buckets = new Map();
  let minH = Infinity;
  let maxH = -Infinity;
  let quadCount = 0;

  for (let rz = 0; rz < rows - 1; rz++) {
    const gz0 = rz * s;
    const gz1 = gz0 + s;
    for (let rx = 0; rx < cols - 1; rx++) {
      const gx0 = rx * s;
      const gx1 = gx0 + s;
      const c00 = cellAt(gx0, gz0);
      const c10 = cellAt(gx1, gz0);
      const c11 = cellAt(gx1, gz1);
      const c01 = cellAt(gx0, gz1);

      const h00 = mapSignedHeight(c00);
      const h10 = mapSignedHeight(c10);
      const h11 = mapSignedHeight(c11);
      const h01 = mapSignedHeight(c01);
      const qMin = Math.min(h00, h10, h11, h01);
      const qMax = Math.max(h00, h10, h11, h01);
      if (qMin < minH) minH = qMin;
      if (qMax > maxH) maxH = qMax;

      const tileIdx = c00 & 0x3F;
      const useTex = hasTextures && tileIdx < textures.length;
      const key = useTex ? tileIdx : -1;
      let b = buckets.get(key);
      if (!b) {
        b = { tileIdx: key, useTex, vertices: [], uv: [], colors: [], indices: [] };
        buckets.set(key, b);
      }

      const base = b.vertices.length;
      b.vertices.push(
        posOf(gx0, gz0, h00),
        posOf(gx1, gz0, h10),
        posOf(gx1, gz1, h11),
        posOf(gx0, gz1, h01),
      );
      if (useTex) {
        const uvs = uvTable[mapTileRotationIndex(c00)];
        b.uv.push(uvs[0], uvs[1], uvs[2], uvs[3]);
      } else {
        b.uv.push([0, 0], [1, 0], [1, 1], [0, 1]);
        const rgb0 = colorOf(c00);
        const rgb1 = colorOf(c10);
        const rgb2 = colorOf(c11);
        const rgb3 = colorOf(c01);
        b.colors.push(...rgb0, ...rgb1, ...rgb2, ...rgb3);
      }
      b.indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
      quadCount++;
    }
  }

  const floors = [];
  const sortedKeys = [...buckets.keys()].sort((a, b) => a - b);
  for (const k of sortedKeys) {
    const b = buckets.get(k);
    if (!b.indices.length) continue;
    if (b.useTex) {
      floors.push({
        type: 'terrain',
        label: `Tile_${String(b.tileIdx).padStart(2, '0')}`,
        vertices: b.vertices,
        uv: b.uv,
        indices: b.indices,
        color: null,
        tpage: texSlotBase + b.tileIdx,
        clut: 0,
        semi: false,
      });
    } else {
      floors.push({
        type: 'terrain',
        label: 'Heightfield_RGB',
        vertices: b.vertices,
        uv: b.uv,
        colors: b.colors,
        indices: b.indices,
        color: '#808080',
        tpage: -1,
        clut: 0,
        semi: false,
      });
    }
  }

  return {
    level: levelName,
    source: `DATA/${levelName}.MAP`,
    grid: [MAP_GRID, MAP_GRID],
    step: s,
    quadCount,
    minHeight: Number.isFinite(minH) ? minH : 0,
    maxHeight: Number.isFinite(maxH) ? maxH : 0,
    rooms: [
      {
        index: 0,
        shell: null,
        props: [],
        portals: [],
        floors,
      },
    ],
  };
}
