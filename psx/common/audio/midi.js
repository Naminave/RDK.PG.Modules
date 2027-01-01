/**
 * Hardware-standard SMF MIDI writer & Sony PS1 `pQES` (SEQ) -> Standard MIDI (.mid) converter.
 * Zero dependencies; reusable across PlayGround engines and headless Node analyzers.
 */

export function encodeVlq(value) {
  let v = Math.max(0, value >>> 0);
  const bytes = [v & 0x7F];
  v >>>= 7;
  while (v > 0) {
    bytes.push((v & 0x7F) | 0x80);
    v >>>= 7;
  }
  bytes.reverse();
  return bytes;
}

function writeU32BE(out, v) {
  out.push((v >>> 24) & 0xFF, (v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF);
}

function writeU16BE(out, v) {
  out.push((v >>> 8) & 0xFF, v & 0xFF);
}

/**
 * Build a Standard MIDI File (SMF) from normalized tracks.
 * @param {object} opts
 * @param {number} [opts.ppqn=480]
 * @param {number} [opts.tempoUsPerQn=500000]
 * @param {Array<Array<{tick:number, bytes:number[]}>>} opts.tracks
 * @returns {Uint8Array}
 */
export function buildMidiFile({ ppqn = 480, tempoUsPerQn = 500000, format = 1, tracks = [] } = {}) {
  const safeFormat = tracks.length <= 1 ? 0 : format;
  const out = [0x4D, 0x54, 0x68, 0x64]; // "MThd"
  writeU32BE(out, 6);
  writeU16BE(out, safeFormat);
  writeU16BE(out, tracks.length);
  writeU16BE(out, ppqn & 0x7FFF);

  for (let ti = 0; ti < tracks.length; ti++) {
    const events = [...tracks[ti]].sort((a, b) => a.tick - b.tick);
    const body = [];
    if (ti === 0 && tempoUsPerQn > 0) {
      const t = Math.max(1, Math.min(0xFFFFFF, Math.round(tempoUsPerQn)));
      body.push(0x00, 0xFF, 0x51, 0x03, (t >>> 16) & 0xFF, (t >>> 8) & 0xFF, t & 0xFF);
    }
    let prevTick = 0;
    for (const ev of events) {
      const dt = Math.max(0, Math.round(ev.tick) - prevTick);
      prevTick = Math.max(prevTick, Math.round(ev.tick));
      body.push(...encodeVlq(dt), ...ev.bytes);
    }
    body.push(0x00, 0xFF, 0x2F, 0x00); // End of Track
    out.push(0x4D, 0x54, 0x72, 0x6B); // "MTrk"
    writeU32BE(out, body.length);
    for (let i = 0; i < body.length; i++) out.push(body[i]);
  }
  return new Uint8Array(out);
}

/**
 * Convert a standard Sony PlayStation `pQES` (SEQ) file directly to SMF Type-0 `.mid`.
 */
export function parsePqesHeader(bytes) {
  if (!bytes || bytes.byteLength < 15) return null;
  if (bytes[0] !== 0x70 || bytes[1] !== 0x51 || bytes[2] !== 0x45 || bytes[3] !== 0x53) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true) === 0x01000000 ? 1 : dv.getUint32(4, false);
  const ppqn = dv.getUint16(8, false) || 384;
  const tempoUsPerQn = (bytes[10] << 16) | (bytes[11] << 8) | bytes[12];
  return {
    magic: 'pQES',
    version,
    ppqn,
    tempoUsPerQn: tempoUsPerQn || 500000,
    bpm: tempoUsPerQn ? +(60000000 / tempoUsPerQn).toFixed(2) : 120,
    timeSigNum: bytes[13] || 4,
    timeSigDenom: bytes[14] || 4,
    eventOffset: 15,
  };
}

export function convertPqesToMidi(bytes) {
  const hdr = parsePqesHeader(bytes);
  if (!hdr) return null;
  const rawTrack = bytes.subarray(hdr.eventOffset);
  const t = Math.max(1, Math.min(0xFFFFFF, hdr.tempoUsPerQn));
  const metaTempo = [0x00, 0xFF, 0x51, 0x03, (t >>> 16) & 0xFF, (t >>> 8) & 0xFF, t & 0xFF];
  const hasEot = rawTrack.length >= 3 &&
    rawTrack[rawTrack.length - 3] === 0xFF &&
    rawTrack[rawTrack.length - 2] === 0x2F &&
    rawTrack[rawTrack.length - 1] === 0x00;
  const bodyLen = metaTempo.length + rawTrack.length + (hasEot ? 0 : 4);
  const out = new Uint8Array(14 + 8 + bodyLen);
  const dv = new DataView(out.buffer);
  out.set([0x4D, 0x54, 0x68, 0x64], 0);
  dv.setUint32(4, 6, false);
  dv.setUint16(8, 0, false); // SMF Type 0
  dv.setUint16(10, 1, false);
  dv.setUint16(12, hdr.ppqn & 0x7FFF, false);
  out.set([0x4D, 0x54, 0x72, 0x6B], 14);
  dv.setUint32(18, bodyLen, false);
  let pos = 22;
  out.set(metaTempo, pos); pos += metaTempo.length;
  out.set(rawTrack, pos); pos += rawTrack.length;
  if (!hasEot) out.set([0x00, 0xFF, 0x2F, 0x00], pos);
  return { header: hdr, midi: out };
}
