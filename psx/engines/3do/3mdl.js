/**
 * 3DO 3MDL / AMDL (.MDL / .CDL) command-stream mesh decoder for RDK.PG (psx/engines/3do).
 * Matches Tools/BinaryPipeline/convert_3do_assets.py and SARGE.EXE 0x80082ACC handler table
 * (583/589 exact header face counts, 0 AMDL bone tail mismatches).
 */

function matVec(m, v) {
  return [
    (m[0] * v[0] + m[1] * v[1] + m[2] * v[2]) / 4096.0,
    (m[3] * v[0] + m[4] * v[1] + m[5] * v[2]) / 4096.0,
    (m[6] * v[0] + m[7] * v[1] + m[8] * v[2]) / 4096.0,
  ];
}

export function parseAmdlSkeleton(bytes, fsz) {
  const tailLen = bytes.length - fsz;
  if (tailLen < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + fsz, tailLen);
  const nBones = view.getUint32(12, true);
  const parentsPad = (nBones + 3) & ~3;
  const expected = 16 + parentsPad + nBones * 32;
  if (!nBones || tailLen !== expected) return null;

  const parents = new Array(nBones);
  for (let i = 0; i < nBones; i++) parents[i] = view.getInt8(16 + i);
  const boff = 16 + parentsPad;
  const locals = new Array(nBones);
  for (let i = 0; i < nBones; i++) {
    const base = boff + i * 32;
    const m = new Array(9);
    for (let k = 0; k < 9; k++) m[k] = view.getInt16(base + k * 2, true);
    const t = [
      view.getInt32(base + 20, true),
      view.getInt32(base + 24, true),
      view.getInt32(base + 28, true),
    ];
    locals[i] = { m, t };
  }

  const globals = new Array(nBones).fill(null);
  const resolve = (i) => {
    if (globals[i]) return globals[i];
    const loc = locals[i];
    const p = parents[i];
    if (p < 0 || p >= nBones) {
      globals[i] = { m: loc.m, t: [loc.t[0], loc.t[1], loc.t[2]] };
    } else {
      const par = resolve(p);
      const rt = matVec(par.m, loc.t);
      globals[i] = { m: loc.m, t: [par.t[0] + rt[0], par.t[1] + rt[1], par.t[2] + rt[2]] };
    }
    return globals[i];
  };
  for (let i = 0; i < nBones; i++) resolve(i);
  return { nBones, parents, globals };
}

const SKIP_EMIT_OPS = new Set([
  0x20, 0x24, 0x28, 0x2C,
  0x58, 0x5C,
  0x60, 0x64, 0x68, 0x6C,
  0x70, 0x74, 0x78, 0x7C,
  0x80, 0x84, 0x88, 0x8C,
]);

export function decode3Mdl(bytes, { includeWeapons = false } = {}) {
  if (!bytes || bytes.length < 24) return null;
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== '3MDL' && magic !== 'AMDL') return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nParts = view.getUint32(4, true);
  const nVerts = view.getUint32(8, true);
  const nFacesHeader = view.getUint32(12, true);
  const scale = view.getUint32(16, true);
  const fsz = view.getUint32(20, true);
  if (24 + nVerts * 8 > bytes.length) return null;

  const skeleton = magic === 'AMDL' ? parseAmdlSkeleton(bytes, fsz) : null;
  const verts = new Array(nVerts);
  for (let i = 0; i < nVerts; i++) {
    const off = 24 + i * 8;
    const vx = view.getInt16(off, true);
    const vy = view.getInt16(off + 2, true);
    const vz = view.getInt16(off + 4, true);
    const bidx = view.getInt16(off + 6, true);
    if (skeleton && bidx >= 0 && bidx < skeleton.nBones) {
      const gb = skeleton.globals[bidx];
      const rv = matVec(gb.m, [vx, vy, vz]);
      verts[i] = [gb.t[0] + rv[0], gb.t[1] + rv[1], gb.t[2] + rv[2]];
    } else {
      verts[i] = [vx, vy, vz];
    }
  }

  let pos = 24 + nVerts * 8;
  const end = Math.min(fsz, bytes.length);
  let primMode = 0x40;
  let texIdx = 0;
  const vidx = [0, 0, 0, 0];
  const uvs = [[0, 0], [0, 0], [0, 0], [0, 0]];
  const cols = [[128, 128, 128], [128, 128, 128], [128, 128, 128], [128, 128, 128]];
  const faces = [];
  const weapons = [];
  let currentWeapon = null;
  let weaponEnd = 0;
  let totalDecodedFaces = 0;

  while (pos + 4 <= end) {
    if (currentWeapon && pos >= weaponEnd) currentWeapon = null;
    const b0 = bytes[pos];
    const b1 = bytes[pos + 1];
    const b2 = bytes[pos + 2];
    const b3 = bytes[pos + 3];
    if (b0 === 0x68 && b1 === 0 && b2 === 0 && b3 === 0) break;

    const op = b0 & 0xFC;
    const flags = b0 & 0x03;
    if (op === 0x70 && pos + 28 <= end) {
      const chunkSize = b1 | (b2 << 8) | (b3 << 16);
      const mask = view.getUint32(pos + 4, true);
      let name = '';
      for (let k = 12; k < 28 && bytes[pos + k] !== 0; k++) {
        name += String.fromCharCode(bytes[pos + k]);
      }
      currentWeapon = {
        name: name.trim(),
        mask: `0x${mask.toString(16).toUpperCase().padStart(8, '0')}`,
        size: chunkSize,
        faceCount: 0,
      };
      weapons.push(currentWeapon);
      weaponEnd = pos + chunkSize;
      pos += 28;
      continue;
    }

    pos += 4;
    if (op === 0x5C) {
      primMode = b3;
    } else if (op === 0x58) {
      texIdx = b3;
    } else if (op <= 0x0C) {
      cols[op >> 2] = [b1, b2, b3];
    } else if (op >= 0x20 && op <= 0x2C) {
      uvs[(op - 0x20) >> 2] = [b1, b2];
    } else if (op >= 0x30 && op <= 0x3C) {
      vidx[(op - 0x30) >> 2] = b1 | ((b2 & 0x0F) << 8);
    } else if (op >= 0x40 && op <= 0x54) {
      const idxA = b1 | ((b2 & 0x0F) << 8);
      const idxB = (b2 >> 4) | (b3 << 4);
      if (op === 0x40) { vidx[1] = idxA; vidx[0] = idxB; }
      else if (op === 0x44) { vidx[2] = idxA; vidx[1] = idxB; }
      else if (op === 0x48) { vidx[3] = idxA; vidx[2] = idxB; }
      else if (op === 0x4C) { vidx[2] = idxA; vidx[0] = idxB; }
      else if (op === 0x50) { vidx[3] = idxA; vidx[0] = idxB; }
      else if (op === 0x54) { vidx[3] = idxA; vidx[1] = idxB; }
    }

    if (flags && !SKIP_EMIT_OPS.has(op)) {
      totalDecodedFaces++;
      if (currentWeapon) {
        currentWeapon.faceCount++;
        if (!includeWeapons) continue;
      }
      const isQuad = (primMode & 0x10) !== 0;
      const isTex = (primMode & 0x80) !== 0;
      const indices = isQuad ? vidx.slice(0, 4) : vidx.slice(0, 3);
      if (indices.every((ix) => ix >= 0 && ix < nVerts)) {
        faces.push({
          vidx: indices,
          tex: isTex ? texIdx : -1,
          uv: uvs.slice(0, indices.length).map((u) => [u[0], u[1]]),
          color: [cols[0][0], cols[0][1], cols[0][2]],
          group: currentWeapon ? `weapon_${currentWeapon.name.replace(/\s+/g, '_')}` : 'body',
        });
      }
    }
  }

  return {
    magic,
    nParts,
    nVerts,
    nFacesHeader,
    totalDecodedFaces,
    scale,
    boneCount: skeleton ? skeleton.nBones : 0,
    weapons,
    verts,
    faces,
  };
}
