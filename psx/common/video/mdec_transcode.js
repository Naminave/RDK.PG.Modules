/**
 * Experimental zero-IDCT DCT-domain transcoder: PS1 MDEC BS v2/v3 -> Baseline JPEG (JFIF).
 *
 * Hypothesis: PS1 MDEC frames are intra-coded 8x8 DCT 4:2:0 blocks (JPEG-like). By translating
 * VLC symbols directly into standard JPEG Huffman bits and reordering macroblocks from column-major
 * to row-major in the DCT domain, we skip BOTH IDCT and YCbCr->RGB on CPU JS so Chromium's native
 * C++/SIMD/GPU JPEG decoder (createImageBitmap / ImageDecoder / <img>) can do the pixel synthesis.
 *
 * Zero DOM dependencies, zero external binaries (browser + Node safe).
 */
import {
  DC_CHR_LUT,
  DC_LUM_LUT,
  HalfwordBitReader,
  VLC_LUT,
  ZIGZAG_IQ,
  parseBsHeader,
} from './mdec.js';

// Standard ITU-T T.81 Annex K.3 Baseline Huffman tables (DC luma, DC chroma, AC luma, AC chroma).
const STD_DC_LUM_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const STD_DC_LUM_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const STD_DC_CHR_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const STD_DC_CHR_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const STD_AC_LUM_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
const STD_AC_LUM_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
  0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
  0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
  0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
  0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

const STD_AC_CHR_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
const STD_AC_CHR_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
  0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
  0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
  0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
  0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
  0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
  0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

function buildHuffEncTables(bits, vals) {
  const codes = new Uint32Array(256);
  const lens = new Uint8Array(256);
  let code = 0;
  let vi = 0;
  for (let len = 1; len <= 16; len++) {
    const cnt = bits[len - 1];
    for (let i = 0; i < cnt; i++) {
      const sym = vals[vi++];
      codes[sym] = code;
      lens[sym] = len;
      code++;
    }
    code <<= 1;
  }
  return { codes, lens };
}

const HT_DC_LUM = buildHuffEncTables(STD_DC_LUM_BITS, STD_DC_LUM_VALS);
const HT_DC_CHR = buildHuffEncTables(STD_DC_CHR_BITS, STD_DC_CHR_VALS);
const HT_AC_LUM = buildHuffEncTables(STD_AC_LUM_BITS, STD_AC_LUM_VALS);
const HT_AC_CHR = buildHuffEncTables(STD_AC_CHR_BITS, STD_AC_CHR_VALS);

// Precompute bit-size lookup for magnitudes 0..2047.
const MAG_BITS = new Uint8Array(2048);
for (let m = 1; m < 2048; m++) {
  MAG_BITS[m] = 32 - Math.clz32(m);
}

// Fast byte-stuffed JPEG bitstream writer.
class JpegBitWriter {
  constructor(initialCap = 16384) {
    this.buf = new Uint8Array(initialCap);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  ensureCap(extra) {
    if (this.pos + extra <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.pos + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  writeByte(b) {
    if (this.pos >= this.buf.length) this.ensureCap(1024);
    this.buf[this.pos++] = b & 0xFF;
  }

  writeBytes(arr) {
    this.ensureCap(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }

  writeBits(val, len) {
    this.bitBuf = (this.bitBuf << len) | (val & ((1 << len) - 1));
    this.bitCount += len;
    while (this.bitCount >= 8) {
      this.bitCount -= 8;
      const byte = (this.bitBuf >>> this.bitCount) & 0xFF;
      if (this.pos + 2 > this.buf.length) this.ensureCap(4096);
      this.buf[this.pos++] = byte;
      if (byte === 0xFF) this.buf[this.pos++] = 0x00; // JPEG byte-stuffing
    }
  }

  flushBits() {
    if (this.bitCount > 0) {
      const pad = 8 - this.bitCount;
      this.writeBits((1 << pad) - 1, pad); // pad trailing bits with 1s per spec
    }
  }

  finish() {
    return this.buf.subarray(0, this.pos);
  }
}

const dqtTableCache = new Map();

function buildDqtTable(version, qscale) {
  const key = (version << 8) | (qscale & 0xFF);
  const cached = dqtTableCache.get(key);
  if (cached) return cached;
  const dqt = new Uint8Array(64);
  const acScale = new Float32Array(64);
  const dcDqt = version === 3 ? 8 : 2;
  dqt[0] = dcDqt;
  acScale[0] = 1;
  for (let i = 1; i < 64; i++) {
    const exact = (ZIGZAG_IQ[i] * qscale) * 0.125;
    const q = Math.max(1, Math.min(255, Math.round(exact)));
    dqt[i] = q;
    acScale[i] = exact / q;
  }
  const entry = { dqt, acScale };
  dqtTableCache.set(key, entry);
  return entry;
}

function writeDhtSegment(jw, tcTh, bits, vals) {
  jw.writeByte(0xFF);
  jw.writeByte(0xC4);
  const len = 2 + 1 + 16 + vals.length;
  jw.writeByte((len >>> 8) & 0xFF);
  jw.writeByte(len & 0xFF);
  jw.writeByte(tcTh);
  jw.writeBytes(bits);
  jw.writeBytes(vals);
}

function writeJpegHeader(jw, width, height, dqt) {
  // SOI
  jw.writeByte(0xFF); jw.writeByte(0xD8);
  // APP0 JFIF 1.01
  jw.writeBytes([
    0xFF, 0xE0, 0x00, 0x10,
    0x4A, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x01, 0x00,             // version 1.01, aspect ratio units none
    0x00, 0x01, 0x00, 0x01,       // 1:1
    0x00, 0x00,                   // no thumbnail
  ]);
  // DQT (table 0, 8-bit, zigzag order — shared by Y, Cb, Cr)
  jw.writeBytes([0xFF, 0xDB, 0x00, 0x43, 0x00]);
  jw.writeBytes(dqt);
  // SOF0 (Baseline DCT, 8-bit, 4:2:0: Y=2x2, Cb=1x1, Cr=1x1)
  jw.writeBytes([
    0xFF, 0xC0, 0x00, 0x11, 0x08,
    (height >>> 8) & 0xFF, height & 0xFF,
    (width >>> 8) & 0xFF, width & 0xFF,
    0x03,             // 3 components
    0x01, 0x22, 0x00, // Y:  H=2, V=2, QT=0
    0x02, 0x11, 0x00, // Cb: H=1, V=1, QT=0
    0x03, 0x11, 0x00, // Cr: H=1, V=1, QT=0
  ]);
  // DHT (standard Baseline tables)
  writeDhtSegment(jw, 0x00, STD_DC_LUM_BITS, STD_DC_LUM_VALS);
  writeDhtSegment(jw, 0x01, STD_DC_CHR_BITS, STD_DC_CHR_VALS);
  writeDhtSegment(jw, 0x10, STD_AC_LUM_BITS, STD_AC_LUM_VALS);
  writeDhtSegment(jw, 0x11, STD_AC_CHR_BITS, STD_AC_CHR_VALS);
  // SOS
  jw.writeBytes([
    0xFF, 0xDA, 0x00, 0x0C, 0x03,
    0x01, 0x00, // Y:  DC=0, AC=0
    0x02, 0x11, // Cb: DC=1, AC=1
    0x03, 0x11, // Cr: DC=1, AC=1
    0x00, 0x3F, 0x00,
  ]);
}

function encodeJpegBlock(jw, coeffs, baseOff, lastNz, dcTable, acTable, prevDc) {
  const dc = coeffs[baseOff];
  const rawDiff = dc - prevDc;
  const diff = rawDiff >= 2047 ? 2047 : (rawDiff <= -2047 ? -2047 : rawDiff);
  const absD = diff < 0 ? -diff : diff;
  const cat = Math.min(11, MAG_BITS[absD]);
  jw.writeBits(dcTable.codes[cat], dcTable.lens[cat]);
  if (cat > 0) {
    const bits = diff >= 0 ? diff : (diff + (1 << cat) - 1);
    jw.writeBits(bits, cat);
  }

  let zeroRun = 0;
  const end = lastNz;
  for (let k = 1; k <= end; k++) {
    const v = coeffs[baseOff + k];
    if (v === 0) {
      zeroRun++;
      continue;
    }
    while (zeroRun >= 16) {
      jw.writeBits(acTable.codes[0xF0], acTable.lens[0xF0]); // ZRL
      zeroRun -= 16;
    }
    const absV = v < 0 ? -v : v;
    const sz = Math.min(10, absV < 2048 ? MAG_BITS[absV] : (32 - Math.clz32(absV)));
    const clampedV = v >= 1024 ? 1023 : (v <= -1024 ? -1023 : v);
    const sym = (zeroRun << 4) | sz;
    jw.writeBits(acTable.codes[sym], acTable.lens[sym]);
    const bits = clampedV >= 0 ? clampedV : (clampedV + (1 << sz) - 1);
    jw.writeBits(bits, sz);
    zeroRun = 0;
  }
  if (end < 63) {
    jw.writeBits(acTable.codes[0x00], acTable.lens[0x00]); // EOB
  }
  return dc;
}

function parseMdecQuantizedBlock(br, acScale, outArr, outOff, version, dcState, dcIdx) {
  if (br.pos >= br.end && br.bitCount <= 0) return -1;
  if (version === 3) {
    const lut = dcIdx === 2 ? DC_LUM_LUT : DC_CHR_LUT;
    const entryDc = lut[br.peekBits(10)];
    if (entryDc < 0) return -1;
    br.skip(entryDc >>> 8);
    const dcSize = entryDc & 0xFF;
    let diff = 0;
    if (dcSize > 0) {
      const val = br.readBits(dcSize);
      diff = val < (1 << (dcSize - 1)) ? (val - (1 << dcSize) + 1) : val;
    }
    outArr[outOff] = dcState ? (dcState[dcIdx] += diff) : diff;
  } else {
    const dcRaw = br.readBits(10);
    outArr[outOff] = (dcRaw & 0x200) ? (dcRaw - 0x400) : dcRaw;
  }

  let idx = 0;
  let lastNz = 0;
  for (let guard = 0; guard < 66; guard++) {
    const entry = VLC_LUT[br.peek16()];
    if (entry === -2) {
      br.skip(2);
      return lastNz;
    }
    if (entry === -3) {
      br.skip(6);
      const run = br.readBits(6);
      const lvlRaw = br.readBits(10);
      const lvl = (lvlRaw & 0x200) ? (lvlRaw - 0x400) : lvlRaw;
      if (run > 0) outArr.fill(0, outOff + idx + 1, outOff + Math.min(64, idx + run + 1));
      idx += run + 1;
      if (idx >= 64) return -1;
      const s = acScale[idx];
      const q = s === 1 ? lvl : Math.round(lvl * s);
      outArr[outOff + idx] = q;
      if (q !== 0) lastNz = idx;
      continue;
    }
    if (entry === -1) return -1;
    br.skip(entry >>> 16);
    const run = (entry >>> 8) & 0xFF;
    const mag = entry & 0xFF;
    const sign = br.readBits(1);
    const lvl = sign ? -mag : mag;
    if (run > 0) outArr.fill(0, outOff + idx + 1, outOff + Math.min(64, idx + run + 1));
    idx += run + 1;
    if (idx >= 64) return -1;
    const s = acScale[idx];
    const q = s === 1 ? lvl : Math.round(lvl * s);
    outArr[outOff + idx] = q;
    if (q !== 0) lastNz = idx;
  }
  return -1;
}

/**
 * Translate a PS1 MDEC BS v2/v3 bitstream directly into a standard Baseline JPEG (JFIF) byte array.
 * ZERO IDCT, ZERO YCbCr->RGB conversion, ZERO Canvas copy.
 *
 * @param {Uint8Array} bsBytes
 * @param {number} width Multiple of 16
 * @param {number} height Multiple of 16
 * @returns {{ width: number, height: number, qscale: number, version: number, jpeg: Uint8Array, mbDecoded: number, mbTotal: number, losslessAc: boolean, ok: boolean } | null}
 */
// Reusable module-level scratch buffers for DCT-domain transcoding (zero GC churn per frame).
let scratchCoeffStore = new Int16Array(0);
let scratchLastNz = new Uint8Array(0);
const scratchDcState = new Int32Array(3);
const scratchJw = new JpegBitWriter(32768);

export function transcodeMdecBsToJpeg(bsBytes, width, height, opts = {}) {
  const hdr = parseBsHeader(bsBytes, 0);
  if (!hdr) return null;
  if (!width || !height || (width & 15) !== 0 || (height & 15) !== 0) return null;

  const mbW = width >> 4;
  const mbH = height >> 4;
  const mbTotal = mbW * mbH;
  const { dqt, acScale } = buildDqtTable(hdr.version, hdr.qscale);
  const losslessAc = (hdr.qscale === 8 || hdr.qscale === 16 || hdr.qscale === 24);

  const neededCoeffs = mbTotal * 384;
  if (scratchCoeffStore.length < neededCoeffs) {
    scratchCoeffStore = new Int16Array(neededCoeffs);
    scratchLastNz = new Uint8Array(mbTotal * 6);
  }
  const coeffStore = scratchCoeffStore;
  const lastNzArr = scratchLastNz;
  const br = new HalfwordBitReader(bsBytes, 8, bsBytes.length - 8);
  let dcState = null;
  if (hdr.version === 3) {
    scratchDcState[0] = 0;
    scratchDcState[1] = 0;
    scratchDcState[2] = 0;
    dcState = scratchDcState;
  }

  let mbDecoded = 0;
  let ok = true;
  outer: for (let mx = 0; mx < mbW; mx++) {
    for (let my = 0; my < mbH; my++) {
      const dstMbIdx = my * mbW + mx;
      const dstMbBase = dstMbIdx * 384;
      const nzBase = dstMbIdx * 6;
      // MDEC order: Cr(slot 5), Cb(slot 4), Y0(0), Y1(1), Y2(2), Y3(3)
      let nz = parseMdecQuantizedBlock(br, acScale, coeffStore, dstMbBase + 5 * 64, hdr.version, dcState, 0);
      if (nz < 0) { ok = false; break outer; }
      lastNzArr[nzBase + 5] = nz;
      nz = parseMdecQuantizedBlock(br, acScale, coeffStore, dstMbBase + 4 * 64, hdr.version, dcState, 1);
      if (nz < 0) { ok = false; break outer; }
      lastNzArr[nzBase + 4] = nz;
      for (let yb = 0; yb < 4; yb++) {
        nz = parseMdecQuantizedBlock(br, acScale, coeffStore, dstMbBase + yb * 64, hdr.version, dcState, 2);
        if (nz < 0) { ok = false; break outer; }
        lastNzArr[nzBase + yb] = nz;
      }
      mbDecoded++;
    }
  }

  // Zero out any un-decoded macroblocks so stale coefficients from prior frames never leak into truncated JPEGs.
  if (!ok && mbDecoded < mbTotal) {
    for (let seqIdx = mbDecoded; seqIdx < mbTotal; seqIdx++) {
      const mx = Math.floor(seqIdx / mbH);
      const my = seqIdx % mbH;
      const dstMbIdx = my * mbW + mx;
      const dstMbBase = dstMbIdx * 384;
      const nzBase = dstMbIdx * 6;
      coeffStore.fill(0, dstMbBase, dstMbBase + 384);
      lastNzArr.fill(0, nzBase, nzBase + 6);
    }
  }

  // Encode JPEG entropy scan in row-major order.
  const jw = scratchJw;
  jw.pos = 0;
  jw.bitBuf = 0;
  jw.bitCount = 0;
  writeJpegHeader(jw, width, height, dqt);

  let prevDcY = 0;
  let prevDcCb = 0;
  let prevDcCr = 0;
  for (let my = 0; my < mbH; my++) {
    for (let mx = 0; mx < mbW; mx++) {
      const mbIdx = my * mbW + mx;
      const base = mbIdx * 384;
      const nzBase = mbIdx * 6;
      prevDcY = encodeJpegBlock(jw, coeffStore, base + 0, lastNzArr[nzBase + 0], HT_DC_LUM, HT_AC_LUM, prevDcY);
      prevDcY = encodeJpegBlock(jw, coeffStore, base + 64, lastNzArr[nzBase + 1], HT_DC_LUM, HT_AC_LUM, prevDcY);
      prevDcY = encodeJpegBlock(jw, coeffStore, base + 128, lastNzArr[nzBase + 2], HT_DC_LUM, HT_AC_LUM, prevDcY);
      prevDcY = encodeJpegBlock(jw, coeffStore, base + 192, lastNzArr[nzBase + 3], HT_DC_LUM, HT_AC_LUM, prevDcY);
      prevDcCb = encodeJpegBlock(jw, coeffStore, base + 256, lastNzArr[nzBase + 4], HT_DC_CHR, HT_AC_CHR, prevDcCb);
      prevDcCr = encodeJpegBlock(jw, coeffStore, base + 320, lastNzArr[nzBase + 5], HT_DC_CHR, HT_AC_CHR, prevDcCr);
    }
  }
  jw.flushBits();
  jw.writeByte(0xFF); jw.writeByte(0xD9); // EOI

  const jpeg = opts.copy === false ? jw.finish() : jw.buf.slice(0, jw.pos);
  return {
    width,
    height,
    qscale: hdr.qscale,
    version: hdr.version,
    jpeg,
    mbDecoded,
    mbTotal,
    losslessAc,
    ok: ok && mbDecoded === mbTotal,
  };
}
