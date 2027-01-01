/**
 * Uncompressed checksum-verified Concat container unpacker ({ uint32 payload_size, uint32 u8_sum }).
 */
import { viewOf } from '../../../core/js/binary_cursor.js';

const TAG_S3D = 0x4433532E;  // '.S3D'
const TAG_M3D = 0x44334D2E;  // '.M3D'
const TAG_CVT = 0x20545643;  // 'CVT '
const TAG_FRMS = 0x534D5246; // 'FRMS'

function magicStringToUint32LE(str, fallback = TAG_FRMS) {
  if (typeof str !== 'string' || str.length !== 4) return fallback;
  return (
    (str.charCodeAt(0) & 0xFF)
    | ((str.charCodeAt(1) & 0xFF) << 8)
    | ((str.charCodeAt(2) & 0xFF) << 16)
    | ((str.charCodeAt(3) & 0xFF) << 24)
  ) >>> 0;
}

function vctExtent(dv, tag32, pos, end) {
  if (tag32 !== TAG_CVT || pos + 8 > end) return null;
  const count = dv.getUint32(pos + 4, true);
  const extent = pos + 8 + count * 4;
  return count > 0 && count < 4096 && extent <= end ? extent : null;
}

function m3aExtent(bytes, dv, tag32, m3aTag32, pos, end, cfg = {}) {
  if (tag32 !== m3aTag32 || pos + 12 > end) return null;
  const frames = dv.getUint16(pos + 4, true);
  const ft3 = bytes[pos + 6], tris = bytes[pos + 7];
  const ft4 = bytes[pos + 8], quads = bytes[pos + 9];
  const polys = ft3 + tris + ft4 + quads;
  if (!frames || !polys) return null;
  const size = 12
    + (ft3 + tris) * (cfg.tri_base_bytes ?? 12)
    + (ft4 + quads) * (cfg.quad_base_bytes ?? 14)
    + ft3 * (cfg.delta_bytes ?? 6)
    + (frames - 1) * polys * (cfg.delta_bytes ?? 6);
  const extent = pos + size;
  return extent <= end ? extent : null;
}

function modelChunkEnd(dv, start, end, type, cfg = {}) {
  const defaultPointers = type === 'M3D'
    ? ['VERT', 'VOFF', 'VPEM', '.P3D', 'TRIS', 'QUAD', 'NUMF']
    : ['VERT', 'FRMS', 'FT3 ', 'FT4 ', 'GT3 ', 'GT4 ', 'EXTS'];
  const pointers = cfg.header_ptrs ?? defaultPointers;
  const maxBytes = end - start;
  let chunkBytes = 32;

  for (let index = 0; index < 7; index++) {
    const offset = dv.getUint32(start + 4 + index * 4, true);
    if (offset < 32 || offset >= maxBytes || offset + 8 > maxBytes) continue;

    const name = pointers[index];
    let sectionBytes = 8;
    if (type === 'M3D') {
      if (name === 'TRIS' || name === 'QUAD') {
        const layout = cfg[name === 'TRIS' ? 'tris' : 'quad'];
        const stride = layout?.stride ?? (name === 'TRIS' ? 20 : 24);
        sectionBytes += dv.getUint16(start + offset + 4, true) * stride;
      } else if (name === 'VOFF' || name === 'VPEM') {
        sectionBytes += dv.getUint16(start + offset + 4, true) * 2;
      } else if (name === '.P3D' && offset + 24 <= maxBytes) {
        const sectionStart = start + offset;
        const frames = dv.getUint16(sectionStart + 20, true);
        const bones = dv.getUint16(sectionStart + 22, true);
        sectionBytes = 24 + frames * bones * (cfg.matrix_bytes ?? 24);
      }
    } else if (name === 'VERT') {
      sectionBytes += dv.getUint16(start + offset + 4, true) * (cfg.vert_stride ?? 8);
    } else if (name === 'FT3 ' || name === 'FT4 ' || name === 'GT3 ' || name === 'GT4 ') {
      const layout = cfg[name.trim().toLowerCase()];
      if (layout?.stride) sectionBytes += dv.getUint16(start + offset + 4, true) * layout.stride;
    } else if (name === 'FRMS' && cfg.frms_animation && offset + cfg.frms_animation.header_bytes <= maxBytes) {
      const animation = cfg.frms_animation;
      const sectionStart = start + offset;
      const frames = dv.getUint16(sectionStart + animation.frame_count_offset, true);
      const triangles = dv.getUint8(sectionStart + animation.triangle_count_offset);
      const quads = dv.getUint8(sectionStart + animation.quad_count_offset);
      const faces = triangles + quads;
      const requiredBytes = animation.header_bytes
        + triangles * animation.triangle_record_bytes
        + quads * animation.quad_record_bytes
        + Math.max(0, frames - 1) * faces * animation.delta_bytes;
      const alignment = animation.section_alignment ?? 1;
      sectionBytes = requiredBytes + ((alignment - (requiredBytes % alignment)) % alignment);
    }

    const sectionEnd = offset + sectionBytes;
    if (Number.isSafeInteger(sectionEnd) && sectionEnd <= maxBytes) {
      chunkBytes = Math.max(chunkBytes, sectionEnd);
    } else {
      chunkBytes = Math.max(chunkBytes, offset + 8);
    }
  }

  return start + chunkBytes;
}

export function unpackConcat(bytes, cfg = {}, m3aCfg = {}, modelsCfg = {}) {
  const hdrBytes = cfg.header_bytes ?? 8;
  if (!bytes || bytes.length < hdrBytes) return { ok: false, chunks: [] };
  const dv = viewOf(bytes);
  const payloadSz = dv.getUint32(0, true);
  const expectedSum = dv.getUint32(4, true);
  if (hdrBytes + payloadSz > bytes.length) return { ok: false, chunks: [] };
  let sum = 0;
  for (let i = 0; i < payloadSz; i++) sum = (sum + bytes[hdrBytes + i]) >>> 0;
  const payload = bytes.subarray(hdrBytes, hdrBytes + payloadSz);
  const dvPay = viewOf(payload);
  const chunks = [];

  let head = 0;
  while (head < payload.length && payload[head] === 0) head++;
  const isTimHead =
    head + 8 <= payload.length &&
    dvPay.getUint32(head, true) === 0x10 &&
    (dvPay.getUint32(head + 4, true) & ~0x0F) === 0;
  const bsHead =
    !isTimHead &&
    payload.length >= 8 &&
    dvPay.getUint16(2, true) === 0x3800 &&
    (dvPay.getUint16(6, true) === 2 || dvPay.getUint16(6, true) === 3) &&
    dvPay.getUint16(4, true) >= 1 &&
    dvPay.getUint16(4, true) <= 63 &&
    dvPay.getUint16(0, true) >= 4;

  const timExtent = (pos, end) => {
    if (pos + 20 > end || dvPay.getUint32(pos, true) !== 0x10) return null;
    const flags = dvPay.getUint32(pos + 4, true);
    if ((flags & ~0x0F) !== 0) return null;
    let sz = 8;
    if (flags & 0x08) {
      if (pos + sz + 12 > end) return null;
      const cnum = dvPay.getUint32(pos + sz, true);
      if (cnum < 12 || pos + sz + cnum > end) return null;
      sz += cnum;
    }
    if (pos + sz + 12 > end) return null;
    const bnum = dvPay.getUint32(pos + sz, true);
    if (bnum < 12 || pos + sz + bnum > end) return null;
    const w = dvPay.getUint16(pos + sz + 8, true);
    const h = dvPay.getUint16(pos + sz + 10, true);
    if (w === 0 || w > 1024 || h === 0 || h > 1024) return null;
    return pos + sz + bnum;
  };

  if (isTimHead) {
    let cur = head;
    while (cur + 8 <= payload.length) {
      while (cur < payload.length && payload[cur] === 0) cur++;
      if (cur + 8 > payload.length || dvPay.getUint32(cur, true) !== 0x10) break;
      const flags = dvPay.getUint32(cur + 4, true);
      if ((flags & ~0x0F) !== 0) break;
      let sz = 8;
      if (flags & 0x08) {
        if (cur + sz + 12 > payload.length) break;
        const cnum = dvPay.getUint32(cur + sz, true);
        if (cnum < 12 || cur + sz + cnum > payload.length) break;
        sz += cnum;
      }
      if (cur + sz + 12 > payload.length) break;
      const bnum = dvPay.getUint32(cur + sz, true);
      if (bnum < 12 || cur + sz + bnum > payload.length) break;
      sz += bnum;
      chunks.push({ type: 'TIM', data: payload.subarray(cur, cur + sz) });
      cur += sz;
    }
  } else if (bsHead) {
    // Scan BS v2/v3 headers from offset 0 up to any trailing valid TIM (prevents false positives inside pixel data).
    let scanLimit = payload.length;
    const embeddedTims = [];
    for (let pos = 8; pos + 20 <= payload.length; pos += 4) {
      const te = timExtent(pos, payload.length);
      if (te !== null && te - pos >= 1024) {
        scanLimit = pos;
        embeddedTims.push({ pos, end: te });
        break;
      }
    }
    const bsStarts = [];
    for (let pos = 0; pos + 8 <= scanLimit; pos += 4) {
      const szW = dvPay.getUint16(pos, true);
      const magic = dvPay.getUint16(pos + 2, true);
      const qs = dvPay.getUint16(pos + 4, true);
      const ver = dvPay.getUint16(pos + 6, true);
      if (magic === 0x3800 && (ver === 2 || ver === 3) && qs >= 1 && qs <= 63 && szW >= 0x100 && szW < 0x8000) {
        bsStarts.push(pos);
      }
    }
    for (let i = 0; i < bsStarts.length; i++) {
      const st = bsStarts[i];
      const en = i + 1 < bsStarts.length ? bsStarts[i + 1] : scanLimit;
      chunks.push({ type: 'BS', data: payload.subarray(st, en) });
    }
    for (const t of embeddedTims) {
      chunks.push({ type: 'TIM', data: payload.subarray(t.pos, t.end) });
    }
  } else {
    const markers = [];
    const end = payload.length;
    const m3aTag32 = magicStringToUint32LE(m3aCfg.magic, TAG_FRMS);
    let pos = 0;
    while (pos + 4 <= end) {
      const tag32 = dvPay.getUint32(pos, true);
      if (tag32 === TAG_S3D && pos + 32 <= end) {
        let ok = dvPay.getUint32(pos + 4, true) === 32;
        const offsets = [];
        if (ok) {
          for (let k = 0; k < 7; k++) {
            const p = dvPay.getUint32(pos + 4 + k * 4, true);
            if (p < 32 || p >= end - pos) { ok = false; break; }
            offsets.push(p);
          }
        }
        if (ok) {
          const chunkEnd = modelChunkEnd(dvPay, pos, end, 'S3D', modelsCfg.s3d);
          if (chunkEnd > end) {
            pos += 4;
            continue;
          }
          markers.push({ pos, type: 'S3D', end: chunkEnd });
          pos = chunkEnd;
          continue;
        }
      } else if (tag32 === TAG_M3D && pos + 32 <= end) {
        let ok = true;
        const offsets = [];
        for (let k = 0; k < 7; k++) {
          const p = dvPay.getUint32(pos + 4 + k * 4, true);
          if (p < 32 || p >= end - pos) { ok = false; break; }
          offsets.push(p);
        }
        if (ok) {
          const chunkEnd = modelChunkEnd(dvPay, pos, end, 'M3D', modelsCfg.m3d);
          if (chunkEnd > end) {
            pos += 4;
            continue;
          }
          markers.push({ pos, type: 'M3D', end: chunkEnd });
          pos = chunkEnd;
          continue;
        }
      }
      const vctEnd = vctExtent(dvPay, tag32, pos, end);
      if (vctEnd !== null) {
        markers.push({ pos, type: 'VCT', end: vctEnd });
        pos = vctEnd;
        continue;
      }
      const m3aEnd = m3aExtent(payload, dvPay, tag32, m3aTag32, pos, end, m3aCfg);
      if (m3aEnd !== null) {
        markers.push({ pos, type: 'M3A', end: m3aEnd });
        pos = m3aEnd;
        continue;
      }
      pos += 4;
    }
    let tailOffset = 0;
    for (let i = 0; i < markers.length; i++) {
      const st = markers[i].pos;
      const spanEnd = i + 1 < markers.length ? markers[i + 1].pos : end;
      const en = markers[i].end ?? spanEnd;
      if (en > spanEnd) continue;
      chunks.push({ type: markers[i].type, data: payload.subarray(st, en) });
      if (en > tailOffset) tailOffset = en;
    }
    return {
      ok: sum === expectedSum,
      payloadSz,
      expectedSum,
      actualSum: sum,
      chunks,
      tailOffset,
      tail: payload.subarray(tailOffset),
    };
  }
  return {
    ok: sum === expectedSum,
    payloadSz,
    expectedSum,
    actualSum: sum,
    chunks,
    tailOffset: payloadSz,
    tail: payload.subarray(payloadSz),
  };
}
