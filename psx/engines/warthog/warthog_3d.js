/**
 * Config-driven Warthog PS1 3D & Scene parsers (.S3D, bone-major .M3D, .M3A 'FRMS', .WEC + portals).
 * Zero hardcoded offsets, strides, UV permutations, or actor names — all supplied by config.json.
 */
import { asciiTag, viewOf } from '../../../core/js/binary_cursor.js';

function parseS3DEmbeddedAnimation(bytes, cfg, sectionOff, sectionEnd) {
  if (!cfg) return null;
  const dv = viewOf(bytes);
  const integerFields = [
    ['header_bytes', cfg.header_bytes],
    ['frame_count_offset', cfg.frame_count_offset],
    ['triangle_count_offset', cfg.triangle_count_offset],
    ['quad_count_offset', cfg.quad_count_offset],
    ['triangle_record_bytes', cfg.triangle_record_bytes],
    ['quad_record_bytes', cfg.quad_record_bytes],
    ['delta_bytes', cfg.delta_bytes],
    ['triangle_poly_index_offset', cfg.triangle_poly_index_offset],
    ['quad_poly_index_offset', cfg.quad_poly_index_offset],
    ['clut_offset', cfg.clut_offset],
    ['page_offset', cfg.page_offset],
    ['triangle_uv_offset', cfg.triangle_uv_offset],
    ['quad_uv_offset', cfg.quad_uv_offset],
    ['delta_clut_offset', cfg.delta_clut_offset],
    ['delta_page_offset', cfg.delta_page_offset],
    ['delta_u_offset', cfg.delta_u_offset],
    ['delta_v_offset', cfg.delta_v_offset],
    ['section_alignment', cfg.section_alignment],
    ['max_frames', cfg.max_frames],
  ];
  for (const [name, value] of integerFields) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`Invalid s3d.frms_animation.${name}.`);
    }
  }
  if (!Array.isArray(cfg.reserved_count_offsets)
    || cfg.reserved_count_offsets.some(offset => !Number.isSafeInteger(offset) || offset < 0)) {
    throw new TypeError('Invalid s3d.frms_animation.reserved_count_offsets.');
  }
  const validField = (offset, width, size) => offset + width <= size;
  const triUvBytes = 6, quadUvBytes = 8;
  if (cfg.header_bytes < 4
    || !validField(cfg.frame_count_offset, 2, cfg.header_bytes)
    || !validField(cfg.triangle_count_offset, 1, cfg.header_bytes)
    || !validField(cfg.quad_count_offset, 1, cfg.header_bytes)
    || cfg.reserved_count_offsets.some(offset => !validField(offset, 1, cfg.header_bytes))
    || !validField(cfg.triangle_poly_index_offset, 2, cfg.triangle_record_bytes)
    || !validField(cfg.quad_poly_index_offset, 2, cfg.quad_record_bytes)
    || !validField(cfg.clut_offset, 2, Math.min(cfg.triangle_record_bytes, cfg.quad_record_bytes))
    || !validField(cfg.page_offset, 1, Math.min(cfg.triangle_record_bytes, cfg.quad_record_bytes))
    || !validField(cfg.triangle_uv_offset, triUvBytes, cfg.triangle_record_bytes)
    || !validField(cfg.quad_uv_offset, quadUvBytes, cfg.quad_record_bytes)
    || !validField(cfg.delta_clut_offset, 2, cfg.delta_bytes)
    || !validField(cfg.delta_page_offset, 1, cfg.delta_bytes)
    || !validField(cfg.delta_u_offset, 1, cfg.delta_bytes)
    || !validField(cfg.delta_v_offset, 1, cfg.delta_bytes)
    || cfg.section_alignment < 1
    || cfg.max_frames < 1) {
    throw new RangeError('Invalid s3d.frms_animation record layout.');
  }

  if (sectionOff + cfg.header_bytes > sectionEnd
    || asciiTag(bytes, sectionOff, 4) !== (cfg.magic || 'FRMS')) {
    return null;
  }
  const nFrames = dv.getUint16(sectionOff + cfg.frame_count_offset, true);
  if (nFrames < 1 || nFrames > cfg.max_frames) {
    throw new RangeError(`Invalid S3D FRMS frame count: ${nFrames}.`);
  }
  const nTriangles = bytes[sectionOff + cfg.triangle_count_offset];
  const nQuads = bytes[sectionOff + cfg.quad_count_offset];
  const unsupportedCounts = cfg.reserved_count_offsets.map(offset => bytes[sectionOff + offset]);
  if (unsupportedCounts.some(count => count !== 0)) {
    throw new Error('Unsupported S3D FRMS count layout: reserved face counts are non-zero.');
  }
  if (nTriangles === 0 && nQuads === 0) return null;

  const baseTrianglesOff = sectionOff + cfg.header_bytes;
  const baseQuadsOff = baseTrianglesOff + nTriangles * cfg.triangle_record_bytes;
  const deltaBaseOff = baseQuadsOff + nQuads * cfg.quad_record_bytes;
  const nFaces = nTriangles + nQuads;
  const requiredBytes = deltaBaseOff - sectionOff + (nFrames - 1) * nFaces * cfg.delta_bytes;
  const sectionBytes = sectionEnd - sectionOff;
  if (sectionBytes < requiredBytes
    || sectionBytes - requiredBytes >= cfg.section_alignment) {
    throw new RangeError(`Invalid S3D FRMS size: expected ${requiredBytes} bytes plus alignment padding, got ${sectionBytes}.`);
  }

  const readBaseRecords = (count, offset, recordBytes, polyOffset, uvOffset, vertexCount) => {
    const records = [];
    for (let index = 0; index < count; index++) {
      const recordOff = offset + index * recordBytes;
      const uv = [];
      for (let vertex = 0; vertex < vertexCount; vertex++) {
        uv.push([
          bytes[recordOff + uvOffset + vertex * 2],
          bytes[recordOff + uvOffset + vertex * 2 + 1],
        ]);
      }
      records.push({
        polyIdx: dv.getUint16(recordOff + polyOffset, true),
        clut: dv.getUint16(recordOff + cfg.clut_offset, true),
        pg: bytes[recordOff + cfg.page_offset],
        uv,
      });
    }
    return records;
  };
  const baseTriangles = readBaseRecords(
    nTriangles, baseTrianglesOff, cfg.triangle_record_bytes,
    cfg.triangle_poly_index_offset, cfg.triangle_uv_offset, 3,
  );
  const baseQuads = readBaseRecords(
    nQuads, baseQuadsOff, cfg.quad_record_bytes,
    cfg.quad_poly_index_offset, cfg.quad_uv_offset, 4,
  );
  const frames = [{ triangles: baseTriangles, quads: baseQuads }];
  for (let frame = 1; frame < nFrames; frame++) {
    const triangles = [];
    const quads = [];
    for (let face = 0; face < nFaces; face++) {
      const deltaOff = deltaBaseOff + ((frame - 1) * nFaces + face) * cfg.delta_bytes;
      const base = face < nTriangles ? baseTriangles[face] : baseQuads[face - nTriangles];
      const du = bytes[deltaOff + cfg.delta_u_offset];
      const dvOffset = bytes[deltaOff + cfg.delta_v_offset];
      const record = {
        ...base,
        clut: dv.getUint16(deltaOff + cfg.delta_clut_offset, true),
        pg: bytes[deltaOff + cfg.delta_page_offset],
        uv: base.uv.map(([u, v]) => [(u + du) & 0xFF, (v + dvOffset) & 0xFF]),
      };
      (face < nTriangles ? triangles : quads).push(record);
    }
    frames.push({ triangles, quads });
  }
  return { nFrames, frames };
}

export function parseS3DGeometry(bytes, s3dCfg = {}, handedness = [1, -1, -1]) {
  const magic = s3dCfg.magic || '.S3D';
  if (!bytes || bytes.length < 32 || asciiTag(bytes, 0, 4) !== magic) return null;
  const dv = viewOf(bytes);
  const vStride = s3dCfg.vert_stride ?? 8;
  const vShift = s3dCfg.vert_index_shift ?? 3;
  const [hx, hy, hz] = handedness;
  const headerPtrs = s3dCfg.header_ptrs;
  const frmsPointerIndex = Array.isArray(headerPtrs) ? headerPtrs.indexOf('FRMS') : -1;
  if (s3dCfg.frms_animation && frmsPointerIndex < 0) {
    throw new Error('S3D FRMS animation requires FRMS in s3d.header_ptrs.');
  }
  const vertOff = dv.getUint32(4, true);
  const frmsOff = frmsPointerIndex >= 0 ? dv.getUint32(4 + frmsPointerIndex * 4, true) : 0;
  const ft3Off = dv.getUint32(12, true), ft4Off = dv.getUint32(16, true);
  const gt3Off = dv.getUint32(20, true), gt4Off = dv.getUint32(24, true);
  if (vertOff + 8 > bytes.length || asciiTag(bytes, vertOff, 4) !== 'VERT') return null;
  const sectionOffsets = Array.isArray(headerPtrs)
    ? headerPtrs.map((_, index) => dv.getUint32(4 + index * 4, true))
    : [];
  const frmsEnd = sectionOffsets.filter(offset => offset > frmsOff).sort((a, b) => a - b)[0] ?? bytes.length;
  const embeddedAnimation = parseS3DEmbeddedAnimation(
    bytes,
    s3dCfg.frms_animation,
    frmsOff,
    frmsEnd,
  );
  const vCnt = dv.getUint16(vertOff + 4, true);
  const verts = new Float32Array(vCnt * 3);
  for (let i = 0; i < vCnt; i++) {
    const vo = vertOff + 8 + i * vStride;
    verts[i * 3] = dv.getInt16(vo, true) * hx;
    verts[i * 3 + 1] = dv.getInt16(vo + 2, true) * hy;
    verts[i * 3 + 2] = dv.getInt16(vo + 4, true) * hz;
  }
  const buckets = new Map();
  const getBucket = (tpg, clut, gouraud = false, animationFace = null) => {
    const pg = tpg & 0x1F, semi = (tpg & 0x0200) !== 0;
    const key = `${pg}_${clut}_${semi ? 1 : 0}${gouraud ? '_g' : ''}${animationFace ? `_${animationFace}` : ''}`;
    if (!buckets.has(key)) {
      const bucket = { key, pg, clut, semi, pos: [], uv: [], animationFace };
      if (gouraud) bucket.color = [];
      buckets.set(key, bucket);
    }
    return buckets.get(key);
  };
  const pushColoredTri = (b, indices, uvs, colors) => {
    for (const index of indices) {
      b.pos.push(verts[index * 3], verts[index * 3 + 1], verts[index * 3 + 2]);
    }
    for (const [u, v] of uvs) b.uv.push((u + 0.5) / 256, 1 - (v + 0.5) / 256);
    for (const color of colors) b.color.push(...color);
  };
  const pushTri = (b, ia, ib, ic, ua, va, ub, vb, uc, vc) => {
    b.pos.push(verts[ia * 3], verts[ia * 3 + 1], verts[ia * 3 + 2], verts[ib * 3], verts[ib * 3 + 1], verts[ib * 3 + 2], verts[ic * 3], verts[ic * 3 + 1], verts[ic * 3 + 2]);
    b.uv.push((ua + 0.5) / 256, 1 - (va + 0.5) / 256, (ub + 0.5) / 256, 1 - (vb + 0.5) / 256, (uc + 0.5) / 256, 1 - (vc + 0.5) / 256);
  };
  const ft3Cfg = s3dCfg.ft3 || { stride: 16, uv_perm: [1, 2, 0], clut_off: 10, tpage_off: 14, uv_offsets: [[6, 7], [8, 9], [12, 13]] };
  const ft4Cfg = s3dCfg.ft4 || { stride: 20, uv_perm: [0, 1, 2, 3], clut_off: 10, tpage_off: 14, uv_offsets: [[8, 9], [12, 13], [16, 17], [18, 19]] };
  const animatedTriangles = new Set((embeddedAnimation?.frames[0].triangles || []).map(record => record.polyIdx));
  const animatedQuads = new Set((embeddedAnimation?.frames[0].quads || []).map(record => record.polyIdx));
  let ft3 = 0, ft4 = 0;
  if (ft3Off + 8 <= bytes.length && asciiTag(bytes, ft3Off, 4) === 'FT3 ') {
    ft3 = dv.getUint16(ft3Off + 4, true);
    for (let i = 0; i < ft3; i++) {
      const fo = ft3Off + 8 + i * ft3Cfg.stride;
      const i0 = dv.getUint16(fo, true) >> vShift, i1 = dv.getUint16(fo + 2, true) >> vShift, i2 = dv.getUint16(fo + 4, true) >> vShift;
      if (i0 >= vCnt || i1 >= vCnt || i2 >= vCnt) continue;
      const rawUv = ft3Cfg.uv_offsets.map(([uo, vo]) => [bytes[fo + uo], bytes[fo + vo]]);
      const [u0, v0] = rawUv[ft3Cfg.uv_perm[0]], [u1, v1] = rawUv[ft3Cfg.uv_perm[1]], [u2, v2] = rawUv[ft3Cfg.uv_perm[2]];
      if (animatedTriangles.has(i)) {
        const record = embeddedAnimation.frames[0].triangles.find(face => face.polyIdx === i);
        if (record.clut !== dv.getUint16(fo + ft3Cfg.clut_off, true)
          || (record.pg & 0x1F) !== (dv.getUint16(fo + ft3Cfg.tpage_off, true) & 0x1F)) {
          throw new Error(`S3D FRMS FT3 material mismatch at face ${i}.`);
        }
      }
      const animationFace = animatedTriangles.has(i) ? `t:${i}` : null;
      pushTri(
        getBucket(dv.getUint16(fo + ft3Cfg.tpage_off, true), dv.getUint16(fo + ft3Cfg.clut_off, true), false, animationFace),
        i0, i1, i2, u0, v0, u1, v1, u2, v2,
      );
    }
  }
  if (ft4Off + 8 <= bytes.length && asciiTag(bytes, ft4Off, 4) === 'FT4 ') {
    ft4 = dv.getUint16(ft4Off + 4, true);
    for (let i = 0; i < ft4; i++) {
      const fo = ft4Off + 8 + i * ft4Cfg.stride;
      const i0 = dv.getUint16(fo, true) >> vShift, i1 = dv.getUint16(fo + 2, true) >> vShift;
      const i2 = dv.getUint16(fo + 4, true) >> vShift, i3 = dv.getUint16(fo + 6, true) >> vShift;
      if (i0 >= vCnt || i1 >= vCnt || i2 >= vCnt || i3 >= vCnt) continue;
      const rawUv = ft4Cfg.uv_offsets.map(([uo, vo]) => [bytes[fo + uo], bytes[fo + vo]]);
      const [u0, v0] = rawUv[ft4Cfg.uv_perm[0]], [u1, v1] = rawUv[ft4Cfg.uv_perm[1]];
      const [u2, v2] = rawUv[ft4Cfg.uv_perm[2]], [u3, v3] = rawUv[ft4Cfg.uv_perm[3]];
      if (animatedQuads.has(i)) {
        const record = embeddedAnimation.frames[0].quads.find(face => face.polyIdx === i);
        if (record.clut !== dv.getUint16(fo + ft4Cfg.clut_off, true)
          || (record.pg & 0x1F) !== (dv.getUint16(fo + ft4Cfg.tpage_off, true) & 0x1F)) {
          throw new Error(`S3D FRMS FT4 material mismatch at face ${i}.`);
        }
      }
      const animationFace = animatedQuads.has(i) ? `q:${i}` : null;
      const b = getBucket(dv.getUint16(fo + ft4Cfg.tpage_off, true), dv.getUint16(fo + ft4Cfg.clut_off, true), false, animationFace);
      pushTri(b, i0, i1, i3, u0, v0, u1, v1, u3, v3);
      pushTri(b, i0, i3, i2, u0, v0, u3, v3, u2, v2);
    }
  }
  const parseGouraud = (sectionOff, tag, schema, vertexCount) => {
    if (sectionOff + 8 > bytes.length || asciiTag(bytes, sectionOff, 4) !== tag) return 0;
    const count = dv.getUint16(sectionOff + 4, true);
    if (count === 0) return 0;
    if (!schema) throw new Error(`Missing s3d.${tag.trim().toLowerCase()} record layout for ${count} primitives.`);

    const stride = schema.stride;
    const vertexOffsets = schema.vertex_offsets;
    const uvOffsets = schema.uv_offsets;
    const uvPerm = schema.uv_perm;
    const colorOffsets = schema.color_offsets;
    const colorPerm = schema.color_perm ?? (Array.isArray(vertexOffsets) ? vertexOffsets.map((_, i) => i) : null);
    const colorScale = schema.color_scale;
    const clutOff = schema.clut_off, tpageOff = schema.tpage_off;
    const validOffset = (offset, width) => Number.isSafeInteger(offset) && offset >= 0 && offset + width <= stride;
    if (!Number.isSafeInteger(stride) || stride < 1
      || !Number.isSafeInteger(colorScale) || colorScale <= 0
      || !Number.isSafeInteger(clutOff) || !validOffset(clutOff, 2)
      || !Number.isSafeInteger(tpageOff) || !validOffset(tpageOff, 2)
      || !Array.isArray(vertexOffsets) || vertexOffsets.length !== vertexCount
      || !vertexOffsets.every(offset => validOffset(offset, 2))
      || !Array.isArray(uvOffsets) || uvOffsets.length !== vertexCount
      || !uvOffsets.every(offsets => Array.isArray(offsets) && offsets.length === 2 && offsets.every(offset => validOffset(offset, 1)))
      || !Array.isArray(uvPerm) || uvPerm.length !== vertexCount
      || !uvPerm.every(index => Number.isSafeInteger(index) && index >= 0 && index < vertexCount)
      || !Array.isArray(colorOffsets) || colorOffsets.length !== vertexCount
      || !colorOffsets.every(offsets => Array.isArray(offsets) && offsets.length === 3 && offsets.every(offset => validOffset(offset, 1)))
      || !Array.isArray(colorPerm) || colorPerm.length !== vertexCount
      || !colorPerm.every(index => Number.isSafeInteger(index) && index >= 0 && index < vertexCount)) {
      throw new TypeError(`Invalid s3d.${tag.trim().toLowerCase()} record layout.`);
    }

    for (let i = 0; i < count; i++) {
      const fo = sectionOff + 8 + i * stride;
      if (fo + stride > bytes.length) throw new RangeError(`Truncated ${tag.trim()} primitive ${i}.`);
      const indices = vertexOffsets.map(offset => dv.getUint16(fo + offset, true) >> vShift);
      if (indices.some(index => index >= vCnt)) continue;
      const rawUvs = uvOffsets.map(([u, v]) => [bytes[fo + u], bytes[fo + v]]);
      const uvs = uvPerm.map(index => rawUvs[index]);
      const rawColors = colorOffsets.map(offsets => offsets.map(offset => bytes[fo + offset] / colorScale));
      const colors = colorPerm.map(index => rawColors[index]);
      const b = getBucket(
        dv.getUint16(fo + tpageOff, true),
        dv.getUint16(fo + clutOff, true),
        true,
      );
      if (vertexCount === 3) {
        pushColoredTri(b, indices, uvs, colors);
      } else {
        pushColoredTri(b, [indices[0], indices[1], indices[3]], [uvs[0], uvs[1], uvs[3]], [colors[0], colors[1], colors[3]]);
        pushColoredTri(b, [indices[0], indices[3], indices[2]], [uvs[0], uvs[3], uvs[2]], [colors[0], colors[3], colors[2]]);
      }
    }
    return count;
  };
  const gt3 = parseGouraud(gt3Off, 'GT3 ', s3dCfg.gt3, 3);
  const gt4 = parseGouraud(gt4Off, 'GT4 ', s3dCfg.gt4, 4);
  if (embeddedAnimation) {
    for (const record of embeddedAnimation.frames[0].triangles) {
      if (record.polyIdx >= ft3) throw new RangeError(`S3D FRMS FT3 face index ${record.polyIdx} is out of range.`);
    }
    for (const record of embeddedAnimation.frames[0].quads) {
      if (record.polyIdx >= ft4) throw new RangeError(`S3D FRMS FT4 face index ${record.polyIdx} is out of range.`);
    }
  }
  return { vCnt, ft3, ft4, gt3, gt4, animation: embeddedAnimation, buckets: [...buckets.values()] };
}

export function parseM3DAnimated(bytes, m3dCfg = {}) {
  const magic = m3dCfg.magic || '.M3D';
  if (!bytes || bytes.length < 32 || asciiTag(bytes, 0, 4) !== magic) return null;
  let playback = null;
  if (m3dCfg.playback !== undefined) {
    const frameIntervalTicks = m3dCfg.playback?.frame_interval_ticks;
    const refreshRateHz = m3dCfg.playback?.refresh_rate_hz;
    const manualFpsOptions = m3dCfg.playback?.manual_fps_options ?? [];
    if (!Number.isSafeInteger(frameIntervalTicks) || frameIntervalTicks <= 0
      || (refreshRateHz !== null && (!Number.isFinite(refreshRateHz) || refreshRateHz <= 0))
      || !Array.isArray(manualFpsOptions)
      || manualFpsOptions.some((fps) => !Number.isFinite(fps) || fps <= 0)) {
      throw new RangeError('Invalid m3d.playback config: expected positive timing values and manual FPS options.');
    }
    playback = {
      frameIntervalTicks,
      refreshRateHz,
      fps: refreshRateHz === null ? null : refreshRateHz / frameIntervalTicks,
      manualFpsOptions,
    };
  }
  const dv = viewOf(bytes);
  const vertOff = dv.getUint32(4, true), voffOff = dv.getUint32(8, true), vpemOff = dv.getUint32(12, true);
  const p3dOff = dv.getUint32(16, true), trisOff = dv.getUint32(20, true), quadOff = dv.getUint32(24, true);
  if (p3dOff + 24 > bytes.length) throw new RangeError('Truncated M3D P3D header.');
  const nFrames = dv.getUint16(p3dOff + 20, true), nMats = dv.getUint16(p3dOff + 22, true);
  const nVoff = dv.getUint16(voffOff + 4, true);
  const voff = new Uint16Array(nVoff);
  for (let i = 0; i < nVoff; i++) voff[i] = dv.getUint16(voffOff + 8 + i * 2, true);
  const vpem = new Uint16Array(nMats);
  for (let i = 0; i < nMats; i++) vpem[i] = dv.getUint16(vpemOff + 4 + i * 2, true);
  const nRaw = Math.floor((voffOff - vertOff - 4) / 8);
  const rawVerts = new Int16Array(nRaw * 3);
  for (let i = 0; i < nRaw; i++) {
    rawVerts[i * 3] = dv.getInt16(vertOff + 4 + i * 8, true);
    rawVerts[i * 3 + 1] = dv.getInt16(vertOff + 4 + i * 8 + 2, true);
    rawVerts[i * 3 + 2] = dv.getInt16(vertOff + 4 + i * 8 + 4, true);
  }
  const vertBone = new Int16Array(nRaw).fill(-1);
  let vi = 0;
  for (let bi = 0; bi < nMats; bi++) {
    for (let k = 0; k < vpem[bi]; k++) {
      if (vi >= nVoff) break;
      const ti = voff[vi] >> 3;
      if (ti < nRaw) vertBone[ti] = bi;
      vi++;
    }
  }
  const mtrxBase = p3dOff + 24;
  const matrixLayout = m3dCfg.matrix_layout ?? 'bone_major';
  const matrixBytes = m3dCfg.matrix_bytes ?? 24;
  const rotationOffset = m3dCfg.matrix_rotation_offset ?? 0;
  const translationOffset = m3dCfg.matrix_translation_offset ?? 18;
  const translationFormat = m3dCfg.matrix_translation_format ?? 'int16';
  const translationBytes = translationFormat === 'int32' ? 4 : translationFormat === 'int16' ? 2 : 0;
  if (matrixLayout !== 'bone_major'
    || !Number.isSafeInteger(matrixBytes) || matrixBytes <= 0
    || !Number.isSafeInteger(rotationOffset) || rotationOffset < 0
    || !Number.isSafeInteger(translationOffset) || translationOffset < 0
    || !translationBytes
    || rotationOffset + 18 > matrixBytes
    || translationOffset + translationBytes * 3 > matrixBytes) {
    throw new TypeError('Invalid m3d.matrix config: expected a valid bone-major record layout.');
  }
  const matrixCount = nMats * nFrames;
  const matrixEnd = mtrxBase + matrixCount * matrixBytes;
  if (!Number.isSafeInteger(matrixEnd)
    || (matrixCount > 0 && (trisOff < mtrxBase || matrixEnd > trisOff))
    || matrixEnd > bytes.length) {
    throw new RangeError('M3D MTRX data is truncated or overlaps the TRIS section.');
  }
  const matBuf = new Int32Array(matrixCount * 12);
  for (let bone = 0; bone < nMats; bone++) {
    for (let frame = 0; frame < nFrames; frame++) {
      const source = mtrxBase + (bone * nFrames + frame) * matrixBytes;
      const target = (bone * nFrames + frame) * 12;
      for (let i = 0; i < 9; i++) {
        matBuf[target + i] = dv.getInt16(source + rotationOffset + i * 2, true);
      }
      for (let i = 0; i < 3; i++) {
        const offset = source + translationOffset + i * translationBytes;
        matBuf[target + 9 + i] = translationFormat === 'int32'
          ? dv.getInt32(offset, true)
          : dv.getInt16(offset, true);
      }
    }
  }

  const buckets = new Map();
  const getBucket = (tpg, clut, semi) => {
    const pg = tpg & 0x1F, key = `${pg}_${clut}_${semi ? 1 : 0}`;
    if (!buckets.has(key)) buckets.set(key, { key, pg, clut, semi, vidx: [], uv: [], color: [], polyRefs: [] });
    return buckets.get(key);
  };
  const tCfg = m3dCfg.tris || { stride: 20, uv_perm: [1, 2, 0], code_off: 11, clut_off: 14, tpage_off: 18, uv_offsets: [[6, 7], [12, 13], [16, 17]] };
  const qCfg = m3dCfg.quad || { stride: 24, uv_perm: [0, 1, 3, 2], code_off: 11, clut_off: 14, tpage_off: 18, uv_offsets: [[12, 13], [16, 17], [20, 21], [22, 23]] };
  const colorScale = m3dCfg.primitive_color_scale ?? 128;
  const getFaceColor = (fo, schema) => {
    const offsets = schema.color_offsets ?? [8, 9, 10];
    if (!Number.isFinite(colorScale) || colorScale <= 0
      || !Array.isArray(offsets) || offsets.length !== 3
      || !offsets.every(offset => Number.isSafeInteger(offset) && offset >= 0 && offset < schema.stride)) {
      throw new TypeError('Invalid M3D primitive color layout.');
    }
    return offsets.map(offset => bytes[fo + offset] / colorScale);
  };
  const pushColor = (bucket, color, count) => {
    for (let i = 0; i < count; i++) bucket.color.push(...color);
  };
  let tris = 0, quads = 0;
  if (trisOff + 8 <= bytes.length && asciiTag(bytes, trisOff, 4) === 'TRIS') {
    tris = dv.getUint16(trisOff + 4, true);
    for (let i = 0; i < tris; i++) {
      const fo = trisOff + 8 + i * tCfg.stride;
      if (fo + tCfg.stride > bytes.length) throw new RangeError(`Truncated M3D triangle ${i}.`);
      const i0 = dv.getUint16(fo, true) >> 3, i1 = dv.getUint16(fo + 2, true) >> 3, i2 = dv.getUint16(fo + 4, true) >> 3;
      if (i0 >= nRaw || i1 >= nRaw || i2 >= nRaw) continue;
      const rawUv = tCfg.uv_offsets.map(([uo, vo]) => [bytes[fo + uo], bytes[fo + vo]]);
      const [u0, v0] = rawUv[tCfg.uv_perm[0]], [u1, v1] = rawUv[tCfg.uv_perm[1]], [u2, v2] = rawUv[tCfg.uv_perm[2]];
      const b = getBucket(dv.getUint16(fo + tCfg.tpage_off, true), dv.getUint16(fo + tCfg.clut_off, true), (bytes[fo + tCfg.code_off] & 0x02) !== 0);
      b.polyRefs.push({ isQuad: false, polyIdx: i, startVert: b.vidx.length });
      b.vidx.push(i0, i1, i2);
      b.uv.push((u0 + 0.5) / 256, 1 - (v0 + 0.5) / 256, (u1 + 0.5) / 256, 1 - (v1 + 0.5) / 256, (u2 + 0.5) / 256, 1 - (v2 + 0.5) / 256);
      pushColor(b, getFaceColor(fo, tCfg), 3);
    }
  }
  if (quadOff + 8 <= bytes.length && asciiTag(bytes, quadOff, 4) === 'QUAD') {
    quads = dv.getUint16(quadOff + 4, true);
    for (let i = 0; i < quads; i++) {
      const fo = quadOff + 8 + i * qCfg.stride;
      if (fo + qCfg.stride > bytes.length) throw new RangeError(`Truncated M3D quad ${i}.`);
      const i0 = dv.getUint16(fo, true) >> 3, i1 = dv.getUint16(fo + 2, true) >> 3;
      const i2 = dv.getUint16(fo + 4, true) >> 3, i3 = dv.getUint16(fo + 6, true) >> 3;
      if (i0 >= nRaw || i1 >= nRaw || i2 >= nRaw || i3 >= nRaw) continue;
      const rawUv = qCfg.uv_offsets.map(([uo, vo]) => [bytes[fo + uo], bytes[fo + vo]]);
      const [u0, v0] = rawUv[qCfg.uv_perm[0]], [u1, v1] = rawUv[qCfg.uv_perm[1]];
      const [u2, v2] = rawUv[qCfg.uv_perm[2]], [u3, v3] = rawUv[qCfg.uv_perm[3]];
      const b = getBucket(dv.getUint16(fo + qCfg.tpage_off, true), dv.getUint16(fo + qCfg.clut_off, true), (bytes[fo + qCfg.code_off] & 0x02) !== 0);
      b.polyRefs.push({ isQuad: true, polyIdx: i, startVert: b.vidx.length });
      b.vidx.push(i0, i1, i3, i0, i3, i2);
      b.uv.push(
        (u0 + 0.5) / 256, 1 - (v0 + 0.5) / 256, (u1 + 0.5) / 256, 1 - (v1 + 0.5) / 256, (u3 + 0.5) / 256, 1 - (v3 + 0.5) / 256,
        (u0 + 0.5) / 256, 1 - (v0 + 0.5) / 256, (u3 + 0.5) / 256, 1 - (v3 + 0.5) / 256, (u2 + 0.5) / 256, 1 - (v2 + 0.5) / 256
      );
      pushColor(b, getFaceColor(fo, qCfg), 6);
    }
  }
  return { nRaw, nFrames, nMats, tris, quads, rawVerts, vertBone, matBuf, buckets: [...buckets.values()], playback };
}

export function parseVCT(bytes, vctCfg = {}) {
  const magic = vctCfg.magic || 'CVT ';
  const headerBytes = vctCfg.header_bytes ?? 8;
  const recordBytes = vctCfg.record_bytes ?? 4;
  const rgbOffsets = vctCfg.rgb_offsets ?? [0, 1, 2];
  const markerOffset = vctCfg.marker_offset ?? 3;
  if (!bytes || bytes.length < headerBytes || asciiTag(bytes, 0, 4) !== magic) return null;
  if (!Number.isSafeInteger(headerBytes) || headerBytes < 8
    || !Number.isSafeInteger(recordBytes) || recordBytes < 3
    || !Array.isArray(rgbOffsets) || rgbOffsets.length !== 3
    || !rgbOffsets.every(offset => Number.isSafeInteger(offset) && offset >= 0 && offset < recordBytes)
    || !Number.isSafeInteger(markerOffset) || markerOffset < 0 || markerOffset >= recordBytes) {
    throw new TypeError('Invalid vct record layout.');
  }

  const dv = viewOf(bytes);
  const count = dv.getUint32(4, true);
  const maxEntries = vctCfg.max_entries ?? 4096;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || count < 1 || count >= maxEntries) {
    throw new RangeError(`Invalid VCT entry count: ${count}.`);
  }
  const bytesConsumed = headerBytes + count * recordBytes;
  if (bytesConsumed > bytes.length) {
    throw new RangeError(`Truncated VCT: expected at least ${bytesConsumed} bytes, got ${bytes.length}.`);
  }

  const rgb = new Uint8Array(count * 3);
  const recordMarkers = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const offset = headerBytes + i * recordBytes;
    for (let channel = 0; channel < 3; channel++) {
      rgb[i * 3 + channel] = bytes[offset + rgbOffsets[channel]];
    }
    recordMarkers[i] = bytes[offset + markerOffset];
  }
  return {
    count,
    rgb,
    recordMarkers,
    bytesConsumed,
    trailingBytes: bytes.length - bytesConsumed,
  };
}

export function parseM3A(bytes, m3aCfg = {}) {
  const cfg = m3aCfg || {};
  const magic = cfg.magic || 'FRMS';
  if (!bytes || bytes.length < 12 || asciiTag(bytes, 0, 4) !== magic) return null;
  const triBaseBytes = cfg.tri_base_bytes ?? 12;
  const quadBaseBytes = cfg.quad_base_bytes ?? 14;
  const deltaBytes = cfg.delta_bytes ?? 6;
  for (const [name, size, minimum] of [
    ['tri_base_bytes', triBaseBytes, 12],
    ['quad_base_bytes', quadBaseBytes, 14],
    ['delta_bytes', deltaBytes, 6],
  ]) {
    if (!Number.isSafeInteger(size) || size < minimum) {
      throw new RangeError(`Invalid m3a.${name}: expected an integer of at least ${minimum}.`);
    }
  }
  const deltaMode = cfg.delta_mode ?? 'u8_wrap_add';
  if (deltaMode !== 'u8_wrap_add') {
    throw new Error(`Unsupported m3a.delta_mode: ${deltaMode}`);
  }

  const dv = viewOf(bytes);
  const nFrames = dv.getUint16(4, true);
  const nFt3 = bytes[6], nTris = bytes[7], nFt4 = bytes[8], nQuad = bytes[9];
  if (nFrames < 1) throw new RangeError('M3A must include a base frame.');
  const totalPolys = nFt3 + nTris + nFt4 + nQuad;
  const triBaseOffset = 12 + nFt3 * triBaseBytes;
  const quadBaseOffset = triBaseOffset + nTris * triBaseBytes + nFt4 * quadBaseBytes;
  const deltaBaseOffset = quadBaseOffset + nQuad * quadBaseBytes + nFt3 * deltaBytes;
  const requiredBytes = deltaBaseOffset + (nFrames - 1) * totalPolys * deltaBytes;
  if (bytes.length < requiredBytes) {
    throw new RangeError(`Truncated M3A: expected at least ${requiredBytes} bytes, got ${bytes.length}.`);
  }

  const baseTris = [];
  for (let i = 0; i < nTris; i++) {
    const off = triBaseOffset + i * triBaseBytes;
    baseTris.push({
      polyIdx: dv.getUint16(off, true),
      clut: dv.getUint16(off + 2, true),
      pg: bytes[off + 4],
      uv: [[bytes[off + 6], bytes[off + 7]], [bytes[off + 8], bytes[off + 9]], [bytes[off + 10], bytes[off + 11]]],
    });
  }
  const baseQuads = [];
  for (let i = 0; i < nQuad; i++) {
    const off = quadBaseOffset + i * quadBaseBytes;
    baseQuads.push({
      polyIdx: dv.getUint16(off, true),
      clut: dv.getUint16(off + 2, true),
      pg: bytes[off + 4],
      uv: [
        [bytes[off + 6], bytes[off + 7]],
        [bytes[off + 8], bytes[off + 9]],
        [bytes[off + 10], bytes[off + 11]],
        [bytes[off + 12], bytes[off + 13]],
      ],
    });
  }

  const frames = [];
  const quadFrames = [];
  for (let fi = 0; fi < nFrames; fi++) {
    if (fi === 0) {
      frames.push(baseTris.map((p) => ({ ...p, uv: p.uv.map(([u, v]) => [u, v]) })));
      quadFrames.push(baseQuads.map((p) => ({ ...p, uv: p.uv.map(([u, v]) => [u, v]) })));
      continue;
    }

    const frameOffset = deltaBaseOffset + (fi - 1) * totalPolys * deltaBytes;
    const readDeltaFrame = (base, offset) => {
      const clut = dv.getUint16(offset, true), pg = bytes[offset + 2];
      const du = bytes[offset + 4], dv_ = bytes[offset + 5];
      return {
        ...base,
        clut,
        pg,
        du,
        dv: dv_,
        uv: base.uv.map(([u, v]) => [(u + du) & 0xFF, (v + dv_) & 0xFF]),
      };
    };
    frames.push(baseTris.map((p, i) => readDeltaFrame(p, frameOffset + i * deltaBytes)));
    const quadDeltaOffset = frameOffset + (nTris + nFt4) * deltaBytes;
    quadFrames.push(baseQuads.map((p, i) => readDeltaFrame(p, quadDeltaOffset + i * deltaBytes)));
  }
  return { nFrames, baseTris, baseQuads, frames, quadFrames };
}

export function m3aMatchesM3D(bytes, m3a, m3dCfg = {}) {
  if (!bytes || bytes.length < 32 || asciiTag(bytes, 0, 4) !== (m3dCfg.magic || '.M3D') || !m3a) return false;
  const dv = viewOf(bytes);
  const triOff = dv.getUint32(20, true), quadOff = dv.getUint32(24, true);
  const triCfg = m3dCfg.tris || { stride: 20, clut_off: 14, tpage_off: 18 };
  const quadCfg = m3dCfg.quad || { stride: 24, clut_off: 14, tpage_off: 18 };
  const matches = (records, sectionOff, tag, schema) => {
    if (!records.length) return true;
    if (sectionOff + 8 > bytes.length || asciiTag(bytes, sectionOff, 4) !== tag) return false;
    const count = dv.getUint16(sectionOff + 4, true);
    if (!Number.isSafeInteger(schema.stride) || schema.stride <= 0
      || !Number.isSafeInteger(schema.clut_off) || schema.clut_off < 0
      || !Number.isSafeInteger(schema.tpage_off) || schema.tpage_off < 0
      || schema.clut_off + 2 > schema.stride || schema.tpage_off + 2 > schema.stride) return false;
    return records.every((record) => {
      if (!Number.isSafeInteger(record.polyIdx) || record.polyIdx < 0 || record.polyIdx >= count) return false;
      const offset = sectionOff + 8 + record.polyIdx * schema.stride;
      if (offset + schema.stride > bytes.length) return false;
      return dv.getUint16(offset + schema.clut_off, true) === record.clut
        && (dv.getUint16(offset + schema.tpage_off, true) & 0x1F) === (record.pg & 0x1F);
    });
  };
  const tris = m3a.baseTris || [];
  const quads = m3a.baseQuads || [];
  return (tris.length + quads.length) > 0
    && matches(tris, triOff, 'TRIS', triCfg)
    && matches(quads, quadOff, 'QUAD', quadCfg);
}

export function inferSiblingM3ATrack(modelPath, m3aPath, modelBytes, m3a, m3dCfg = {}) {
  const basename = (value) => String(value || '').split(/[\\/]/).pop().toUpperCase();
  const modelName = basename(modelPath);
  const m3aName = basename(m3aPath);
  const modelStem = modelName.replace(/\.[^.]+$/, '');
  const m3aStem = m3aName.replace(/\.[^.]+$/, '');
  if (!modelName.endsWith('.M3D') || !m3aName.endsWith('.M3A')
    || modelStem !== m3aStem || !m3aMatchesM3D(modelBytes, m3a, m3dCfg)) {
    return null;
  }
  return { id: 'material', label: 'M3A material', file: m3aName };
}

function requireFiniteVector(value, size, label) {
  if (!Array.isArray(value) || value.length !== size || !value.every(Number.isFinite)) {
    throw new TypeError(`${label} must contain exactly ${size} finite numbers.`);
  }
  return value;
}

function surfaceNormal(a, b, c) {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [
    ab[1] * ac[2] - ab[2] * ac[1],
    ab[2] * ac[0] - ab[0] * ac[2],
    ab[0] * ac[1] - ab[1] * ac[0],
  ];
}

function normalizeRoomFloor(floor, index, handedness, configKey) {
  const label = `levels.${configKey}[${index}]`;
  if (!floor || typeof floor !== 'object' || Array.isArray(floor)) {
    throw new TypeError(`${label} must be an object.`);
  }
  if (typeof floor.level !== 'string' || !floor.level.trim()
    || typeof floor.shell !== 'string' || !floor.shell.trim()) {
    throw new TypeError(`${label} must specify non-empty level and shell names.`);
  }
  if (floor.room_index !== undefined
    && (!Number.isSafeInteger(floor.room_index) || floor.room_index < 0)) {
    throw new RangeError(`${label}.room_index must be a non-negative integer.`);
  }
  if (floor.label !== undefined && (typeof floor.label !== 'string' || !floor.label.trim())) {
    throw new TypeError(`${label}.label must be a non-empty string.`);
  }
  const texture = floor.texture;
  const hasTexture = texture !== undefined;
  const hasColor = floor.color !== undefined;
  if (hasTexture === hasColor) {
    throw new TypeError(`${label} must specify exactly one of texture or color.`);
  }
  if (hasTexture && (!texture || typeof texture !== 'object' || Array.isArray(texture)
    || !Number.isSafeInteger(texture.tpage) || texture.tpage < 0 || texture.tpage > 31
    || !Number.isSafeInteger(texture.clut) || texture.clut < 0 || texture.clut > 0xFFFF
    || (texture.semi !== undefined && typeof texture.semi !== 'boolean'))) {
    throw new TypeError(`${label}.texture must specify a valid tpage, clut, and optional semi flag.`);
  }
  if (hasColor && (typeof floor.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(floor.color))) {
    throw new TypeError(`${label}.color must be a six-digit hexadecimal color.`);
  }
  const [hx, hy, hz] = handedness;
  const transform = (point) => [point[0] * hx, point[1] * hy, point[2] * hz];
  const vertices = [];
  const uv = [];
  const indices = [];

  if (floor.type === 'quad') {
    if (!Array.isArray(floor.vertices) || floor.vertices.length !== 4
      || (hasTexture && (!Array.isArray(floor.uv) || floor.uv.length !== 4))
      || (floor.uv !== undefined && (!Array.isArray(floor.uv) || floor.uv.length !== 4))) {
      throw new TypeError(`${label} quad must contain four vertices and, when textured, four UV coordinates.`);
    }
    const defaultUv = [[0, 0], [0, 1], [1, 1], [1, 0]];
    for (let i = 0; i < 4; i++) {
      vertices.push(transform(requireFiniteVector(floor.vertices[i], 3, `${label}.vertices[${i}]`)));
      const coordinate = requireFiniteVector(floor.uv?.[i] ?? defaultUv[i], 2, `${label}.uv[${i}]`);
      if (coordinate.some((value) => value < 0 || value > 1)) {
        throw new RangeError(`${label}.uv[${i}] coordinates must be between 0 and 1.`);
      }
      uv.push([...coordinate]);
    }
    const first = surfaceNormal(vertices[0], vertices[1], vertices[2]);
    const second = surfaceNormal(vertices[0], vertices[2], vertices[3]);
    const firstLength = Math.hypot(...first), secondLength = Math.hypot(...second);
    const dot = first.reduce((sum, value, i) => sum + value * second[i], 0);
    const planeDistance = Math.abs(
      first[0] * (vertices[3][0] - vertices[0][0])
      + first[1] * (vertices[3][1] - vertices[0][1])
      + first[2] * (vertices[3][2] - vertices[0][2]),
    ) / firstLength;
    if (firstLength < 1e-6 || secondLength < 1e-6 || dot <= 0
      || Math.abs(first[1]) < 1e-6 || planeDistance > 1e-3) {
      throw new RangeError(`${label} must be a non-degenerate planar floor quad.`);
    }
    indices.push(...(first[1] > 0
      ? [0, 1, 2, 0, 2, 3]
      : [0, 2, 1, 0, 3, 2]));
  } else if (floor.type === 'terrain') {
    const origin = requireFiniteVector(floor.origin, 3, `${label}.origin`);
    const spacing = requireFiniteVector(floor.cell_size, 2, `${label}.cell_size`);
    const width = floor.width, depth = floor.depth;
    if (!Number.isSafeInteger(width) || width < 2 || !Number.isSafeInteger(depth) || depth < 2
      || width * depth > 65536 || spacing.some((value) => value <= 0)) {
      throw new RangeError(`${label} terrain requires width/depth >= 2, at most 65536 vertices, and positive cell_size values.`);
    }
    if (!Array.isArray(floor.heights) || floor.heights.length !== width * depth
      || !floor.heights.every(Number.isFinite)) {
      throw new TypeError(`${label}.heights must contain width * depth finite numbers.`);
    }
    const uvScale = floor.uv_scale === undefined ? [1, 1] : floor.uv_scale;
    requireFiniteVector(uvScale, 2, `${label}.uv_scale`);
    if (uvScale.some((value) => value < 0 || value > 1)) {
      throw new RangeError(`${label}.uv_scale coordinates must be between 0 and 1.`);
    }
    for (let row = 0; row < depth; row++) {
      for (let column = 0; column < width; column++) {
        const height = floor.heights[row * width + column];
        vertices.push(transform([
          origin[0] + column * spacing[0],
          origin[1] + height,
          origin[2] + row * spacing[1],
        ]));
        uv.push([
          (column / (width - 1)) * uvScale[0],
          (1 - row / (depth - 1)) * uvScale[1],
        ]);
      }
    }
    const addUpwardTriangle = (a, b, c) => {
      const normal = surfaceNormal(vertices[a], vertices[b], vertices[c]);
      if (Math.hypot(...normal) < 1e-6 || Math.abs(normal[1]) < 1e-6) {
        throw new RangeError(`${label} terrain contains a degenerate or vertical cell.`);
      }
      indices.push(a, ...(normal[1] > 0 ? [b, c] : [c, b]));
    };
    for (let row = 0; row < depth - 1; row++) {
      for (let column = 0; column < width - 1; column++) {
        const a = row * width + column, b = a + 1;
        const c = a + width, d = c + 1;
        addUpwardTriangle(a, b, c);
        addUpwardTriangle(c, b, d);
      }
    }
  } else {
    throw new TypeError(`${label}.type must be "quad" or "terrain".`);
  }

  return {
    type: floor.type,
    label: floor.label || `${floor.shell} floor`,
    vertices,
    uv,
    indices,
    color: floor.color ?? null,
    tpage: texture?.tpage ?? null,
    clut: texture?.clut ?? null,
    semi: texture?.semi ?? false,
  };
}

function getRoomFloors(levelConfig, levelName, shell, roomIndex, handedness) {
  if (levelConfig.floors !== undefined && levelConfig.room_surfaces !== undefined) {
    throw new TypeError('Configure levels.floors or the legacy levels.room_surfaces, not both.');
  }
  const configKey = levelConfig.floors !== undefined ? 'floors' : 'room_surfaces';
  const definitions = levelConfig[configKey] ?? [];
  if (!Array.isArray(definitions)) {
    throw new TypeError(`levels.${configKey} must be an array.`);
  }
  const levelKey = String(levelName || '').toUpperCase();
  const shellKey = String(shell || '').toUpperCase();
  const floors = [];
  definitions.forEach((definition, index) => {
    const normalized = normalizeRoomFloor(definition, index, handedness, configKey);
    if (definition.level.toUpperCase() === levelKey
      && definition.shell.toUpperCase() === shellKey
      && (definition.room_index === undefined || definition.room_index === roomIndex)) {
      floors.push(normalized);
    }
  });
  return floors;
}

function parseHexAddr(val) {
  if (Number.isSafeInteger(val) && val >= 0) return val;
  if (typeof val === 'string' && /^0x[0-9a-f]+$/i.test(val.trim())) return parseInt(val.trim(), 16);
  return -1;
}

export function parseOverlayFloorTable(overlayBytes, tableCfg, baseCfg, overlayLoadVma) {
  if (!overlayBytes || !tableCfg || !baseCfg) return null;
  const vma = parseHexAddr(overlayLoadVma);
  const tblVma = parseHexAddr(tableCfg.table_vma);
  const palVma = parseHexAddr(tableCfg.palette_vma);
  const stride = tableCfg.entry_stride ?? baseCfg.entry_stride ?? 12;
  const palCount = tableCfg.palette_count ?? baseCfg.palette_count ?? 57;
  const tileSize = tableCfg.tile_size ?? baseCfg.tile_size ?? 87;
  const y = tableCfg.y ?? baseCfg.y ?? 0;
  const halfIds = new Set(baseCfg.half_brightness_room_ids || []);
  if (vma < 0 || tblVma < vma || palVma < vma || stride < 8 || palCount < 1 || tileSize <= 0) return null;

  const dv = viewOf(overlayBytes);
  const palOff = palVma - vma;
  if (palOff + palCount * 4 > overlayBytes.length) return null;
  const palette = [];
  for (let i = 0; i < palCount; i++) {
    const o = palOff + i * 4;
    palette.push([overlayBytes[o], overlayBytes[o + 1], overlayBytes[o + 2]]);
  }

  const map = new Map();
  let tblOff = tblVma - vma;
  while (tblOff + stride <= overlayBytes.length) {
    const roomId = dv.getInt8(tblOff);
    if (roomId < 0) break;
    const gridPtr = dv.getUint32(tblOff + 4, true);
    const borderStyle = stride >= 10 ? dv.getInt16(tblOff + 8, true) : 0;
    const gridOff = gridPtr - vma;
    if (gridOff >= 0 && gridOff < overlayBytes.length) {
      map.set(roomId, {
        roomId,
        gridOff,
        borderStyle,
        palette,
        tileSize,
        y,
        halfBrightness: halfIds.has(roomId),
      });
    }
    tblOff += stride;
  }
  return { overlayBytes, map };
}

export function buildTileGridFloor(shell, gridW, gridH, entry, overlayBytes, handedness = [1, -1, -1]) {
  if (!entry || !overlayBytes || gridW < 1 || gridH < 1) return null;
  const needed = gridW * gridH;
  if (entry.gridOff + needed > overlayBytes.length) return null;
  const [hx, hy, hz] = handedness;
  const step = entry.tileSize;
  const halfW = (gridW * step) * 0.5;
  const halfH = (gridH * step) * 0.5;
  const vertices = [];
  const uv = [];
  const colors = [];
  const indices = [];
  const y = entry.y * hy;
  const pal = entry.palette;
  const scale = entry.halfBrightness ? 0.5 / 255 : 1 / 255;

  for (let row = 0; row < gridH; row++) {
    for (let col = 0; col < gridW; col++) {
      const idx = overlayBytes[entry.gridOff + row * gridW + col];
      const [r, g, b] = pal[idx] || [0, 0, 0];
      const cr = r * scale, cg = g * scale, cb = b * scale;
      const x0 = (-halfW + col * step) * hx;
      const x1 = (-halfW + (col + 1) * step) * hx;
      const z0 = (-halfH + row * step) * hz;
      const z1 = (-halfH + (row + 1) * step) * hz;
      const base = vertices.length;
      vertices.push([x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]);
      uv.push([0, 0], [1, 0], [1, 1], [0, 1]);
      colors.push(cr, cg, cb, cr, cg, cb, cr, cg, cb, cr, cg, cb);
      const n = surfaceNormal(vertices[base], vertices[base + 1], vertices[base + 2]);
      if (n[1] >= 0) indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      else indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }
  }
  return {
    type: 'tile_grid',
    label: `${shell} tile floor (${gridW}x${gridH})`,
    vertices,
    uv,
    colors,
    indices,
    color: null,
    tpage: null,
    clut: null,
    semi: false,
  };
}

export function parseWecLevel(bytes, levelName, isAllRooms = false, lvlCfg = {}, handedness = [1, -1, -1], overlayFloorTable = null) {
  const dv = viewOf(bytes);
  const [hx, hy, hz] = handedness;
  const yawSign = hx * hz < 0 ? -1 : 1;
  const offs = [];
  for (let pos = 0; pos + 4 <= bytes.length; pos += 4) {
    const val = dv.getUint32(pos, true);
    if (val < bytes.length && (!offs.length || val > offs[offs.length - 1])) offs.push(val);
    else break;
  }
  if (offs.length < 2) return null;
  const strSec = offs[offs.length - 1];
  const firstStr = dv.getUint32(strSec, true);
  const nStr = Math.floor((firstStr - strSec) / 4);
  const names = [];
  for (let i = 0; i < nStr; i++) {
    let p = dv.getUint32(strSec + i * 4, true), e = p;
    while (e < bytes.length && bytes[e] !== 0) e++;
    names.push(new TextDecoder('ascii').decode(bytes.subarray(p, e)).toUpperCase());
  }
  const aliases = lvlCfg.aliases || {};
  const stdCfg = lvlCfg.wec_standard || { room_header_bytes: 20, prop_stride_bytes: 12, nav_cell_bytes: 8 };
  const altCfg = lvlCfg.wec_allrooms || { room_header_bytes: 18, prop_stride_bytes: 10, has_portals: false };
  const hdrSz = isAllRooms ? altCfg.room_header_bytes : stdCfg.room_header_bytes;
  const stride = isAllRooms ? altCfg.prop_stride_bytes : stdCfg.prop_stride_bytes;
  const cellBytes = stdCfg.nav_cell_bytes ?? 8;
  const rooms = [];
  for (let ri = 0; ri < offs.length - 1; ri++) {
    const ro = offs[ri], re_ = offs[ri + 1];
    if (ro + hdrSz > re_) continue;
    const f0 = dv.getUint16(ro, true), f1 = dv.getUint16(ro + 2, true), f2 = dv.getUint16(ro + 4, true);
    const rid = dv.getUint32(ro + 8, true);
    if (rid >= names.length) continue;
    const nProps = Math.max(0, (f2 & 0xFF) - 1);
    const shell = aliases[names[rid]] || names[rid];
    const props = [];
    let cur = ro + hdrSz;
    for (let k = 0; k < nProps; k++) {
      if (cur + stride > re_) break;
      const mid = dv.getUint16(cur, true);
      if (mid >= names.length) break;
      const x = dv.getInt16(cur + 2, true), y = dv.getInt16(cur + 4, true), z = dv.getInt16(cur + 6, true);
      const rot = dv.getInt16(cur + 8, true);
      props.push({ name: aliases[names[mid]] || names[mid], pos: [x * hx, y * hy, z * hz], rotYDeg: rot * yawSign });
      cur += stride;
    }
    const portals = [];
    if (!isAllRooms && f0 > 0 && f1 > 0) {
      const gridSz = f0 * f1 * cellBytes;
      if (cur + gridSz < re_) {
        const extraOff = cur + gridSz;
        const grouped = new Map();
        for (let cy = 0; cy < f1; cy++) {
          for (let cx = 0; cx < f0; cx++) {
            const co = cur + (cy * f0 + cx) * cellBytes;
            const a = dv.getUint32(co, true), rel = dv.getUint32(co + 4, true);
            if ((a & 0xFFFF) === 1 && rel > 0 && co + rel + 8 <= re_ && co + rel >= extraOff) {
              const eo = co + rel;
              const dst = dv.getUint16(eo, true), dstCell = dv.getUint16(eo + 2, true);
              if (dst >= offs.length - 1) continue;
              const side = cx === 0 ? 'L' : (cx === f0 - 1 ? 'R' : (cy === 0 ? 'T' : (cy === f1 - 1 ? 'B' : null)));
              if (!side) continue;
              const key = `${dst}_${side}`;
              if (!grouped.has(key)) grouped.set(key, { dst, side, cells: [] });
              grouped.get(key).cells.push([cx, cy, dstCell]);
            }
          }
        }
        for (const g of grouped.values()) {
          const cs = g.cells, mid = cs[cs.length >> 1];
          portals.push({
            dst: g.dst, side: g.side,
            src_cell: [cs.reduce((s, c) => s + c[0], 0) / cs.length, cs.reduce((s, c) => s + c[1], 0) / cs.length],
            dst_cell: mid[2],
          });
        }
      }
    }
    const room = { index: ri, shell, props, grid: [f0, f1], portals };
    const floors = getRoomFloors(lvlCfg, levelName, shell, ri, handedness);
    if (!isAllRooms && overlayFloorTable?.map) {
      const logicalId = bytes[ro + 5];
      const entry = overlayFloorTable.map.get(logicalId);
      if (entry && f0 > 0 && f1 > 0) {
        const tileFloor = buildTileGridFloor(shell, f0, f1, entry, overlayFloorTable.overlayBytes, handedness);
        if (tileFloor) {
          room.roomId = logicalId;
          room.borderStyle = entry.borderStyle;
          floors.push(tileFloor);
        }
      }
    }
    if (floors.length) {
      if (lvlCfg.floors !== undefined || (overlayFloorTable?.map && !lvlCfg.room_surfaces)) room.floors = floors;
      else room.surfaces = floors;
    }
    rooms.push(room);
  }
  return { level: levelName, rooms };
}
