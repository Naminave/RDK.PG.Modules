/**
 * Pure-JS Sony PlayStation MDEC Bitstream (BS v2/v3 / 0x3800) decoder.
 * Zero DOM dependencies, zero external binaries (browser + Node safe).
 * Converts standalone .BS UI screens and .STR FMV frame payloads directly to RGBA or I420.
 */

// Standard PS1 MDEC zigzag scan order (inverse: linear index -> 8x8 matrix index).
export const ZAGZIG = new Uint8Array([
   0,  1,  8, 16,  9,  2,  3, 10,
  17, 24, 32, 25, 18, 11,  4,  5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13,  6,  7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// Standard PS1 MDEC default intra quantization matrix (linear raster order).
export const DEFAULT_IQ = new Uint8Array([
   2, 16, 19, 22, 26, 27, 29, 34,
  16, 16, 22, 24, 27, 29, 34, 37,
  19, 22, 26, 27, 29, 34, 34, 38,
  22, 22, 26, 27, 29, 34, 37, 40,
  22, 26, 27, 29, 32, 35, 40, 48,
  26, 27, 29, 32, 35, 40, 48, 58,
  26, 27, 29, 34, 38, 46, 56, 69,
  27, 29, 35, 38, 46, 56, 69, 83,
]);

// Precompute zigzag-indexed quantization table for fast AC dequantization.
export const ZIGZAG_IQ = new Uint8Array(64);
for (let i = 0; i < 64; i++) {
  ZIGZAG_IQ[i] = DEFAULT_IQ[ZAGZIG[i]];
}

// MPEG-1 Table B.14 (AC coefficients) — matches PSX MDEC BS v2 VLC table.
// Entries: [code, bits, run, level] (level is unsigned magnitude; next bit is sign: 1 -> negative).
const AC_VLC_RAW = [
  // length 2
  [0b11, 2, 0, 1],
  // length 3
  [0b011, 3, 1, 1],
  // length 4
  [0b0100, 4, 0, 2],
  [0b0101, 4, 2, 1],
  // length 5
  [0b00101, 5, 0, 3],
  [0b00111, 5, 3, 1],
  [0b00110, 5, 4, 1],
  // length 6
  [0b000110, 6, 1, 2],
  [0b000111, 6, 5, 1],
  [0b000101, 6, 6, 1],
  [0b000100, 6, 7, 1],
  // length 7
  [0b0000110, 7, 0, 4],
  [0b0000100, 7, 2, 2],
  [0b0000111, 7, 8, 1],
  [0b0000101, 7, 9, 1],
  // length 8
  [0b00100110, 8, 0, 5],
  [0b00100001, 8, 0, 6],
  [0b00100101, 8, 1, 3],
  [0b00100100, 8, 3, 2],
  [0b00100111, 8, 10, 1],
  [0b00100011, 8, 11, 1],
  [0b00100010, 8, 12, 1],
  [0b00100000, 8, 13, 1],
  // length 10
  [0b0000001010, 10, 0, 7],
  [0b0000001100, 10, 1, 4],
  [0b0000001011, 10, 2, 3],
  [0b0000001111, 10, 4, 2],
  [0b0000001001, 10, 5, 2],
  [0b0000001110, 10, 14, 1],
  [0b0000001101, 10, 15, 1],
  [0b0000001000, 10, 16, 1],
  // length 12
  [0b000000011101, 12, 0, 8],
  [0b000000011000, 12, 0, 9],
  [0b000000010011, 12, 0, 10],
  [0b000000010000, 12, 0, 11],
  [0b000000011011, 12, 1, 5],
  [0b000000010100, 12, 2, 4],
  [0b000000011100, 12, 3, 3],
  [0b000000010010, 12, 4, 3],
  [0b000000011110, 12, 6, 2],
  [0b000000010101, 12, 7, 2],
  [0b000000010001, 12, 8, 2],
  [0b000000011111, 12, 17, 1],
  [0b000000011010, 12, 18, 1],
  [0b000000011001, 12, 19, 1],
  [0b000000010111, 12, 20, 1],
  [0b000000010110, 12, 21, 1],
  // length 13
  [0b0000000011010, 13, 0, 12],
  [0b0000000011001, 13, 0, 13],
  [0b0000000011000, 13, 0, 14],
  [0b0000000010111, 13, 0, 15],
  [0b0000000010110, 13, 1, 6],
  [0b0000000010101, 13, 1, 7],
  [0b0000000010100, 13, 2, 5],
  [0b0000000010011, 13, 3, 4],
  [0b0000000010010, 13, 5, 3],
  [0b0000000010001, 13, 9, 2],
  [0b0000000010000, 13, 10, 2],
  [0b0000000011111, 13, 22, 1],
  [0b0000000011110, 13, 23, 1],
  [0b0000000011101, 13, 24, 1],
  [0b0000000011100, 13, 25, 1],
  [0b0000000011011, 13, 26, 1],
  // length 14
  [0b00000000011111, 14, 0, 16],
  [0b00000000011110, 14, 0, 17],
  [0b00000000011101, 14, 0, 18],
  [0b00000000011100, 14, 0, 19],
  [0b00000000011011, 14, 0, 20],
  [0b00000000011010, 14, 0, 21],
  [0b00000000011001, 14, 0, 22],
  [0b00000000011000, 14, 0, 23],
  [0b00000000010111, 14, 0, 24],
  [0b00000000010110, 14, 0, 25],
  [0b00000000010101, 14, 0, 26],
  [0b00000000010100, 14, 0, 27],
  [0b00000000010011, 14, 0, 28],
  [0b00000000010010, 14, 0, 29],
  [0b00000000010001, 14, 0, 30],
  [0b00000000010000, 14, 0, 31],
  // length 15
  [0b000000000011000, 15, 0, 32],
  [0b000000000010111, 15, 0, 33],
  [0b000000000010110, 15, 0, 34],
  [0b000000000010101, 15, 0, 35],
  [0b000000000010100, 15, 0, 36],
  [0b000000000010011, 15, 0, 37],
  [0b000000000010010, 15, 0, 38],
  [0b000000000010001, 15, 0, 39],
  [0b000000000010000, 15, 0, 40],
  [0b000000000011111, 15, 1, 8],
  [0b000000000011110, 15, 1, 9],
  [0b000000000011101, 15, 1, 10],
  [0b000000000011100, 15, 1, 11],
  [0b000000000011011, 15, 1, 12],
  [0b000000000011010, 15, 1, 13],
  [0b000000000011001, 15, 1, 14],
  // length 16
  [0b0000000000010011, 16, 1, 15],
  [0b0000000000010010, 16, 1, 16],
  [0b0000000000010001, 16, 1, 17],
  [0b0000000000010000, 16, 1, 18],
  [0b0000000000010100, 16, 6, 3],
  [0b0000000000011010, 16, 11, 2],
  [0b0000000000011001, 16, 12, 2],
  [0b0000000000011000, 16, 13, 2],
  [0b0000000000010111, 16, 14, 2],
  [0b0000000000010110, 16, 15, 2],
  [0b0000000000010101, 16, 16, 2],
  [0b0000000000011111, 16, 27, 1],
  [0b0000000000011110, 16, 28, 1],
  [0b0000000000011101, 16, 29, 1],
  [0b0000000000011100, 16, 30, 1],
  [0b0000000000011011, 16, 31, 1],
];

// Standard MPEG-1 Table B.12 (luma) and B.13 (chroma) DC size VLC tables for MDEC BS v3.
const DC_LUM_RAW = [
  [0b100, 3, 0],
  [0b00, 2, 1],
  [0b01, 2, 2],
  [0b101, 3, 3],
  [0b110, 3, 4],
  [0b1110, 4, 5],
  [0b11110, 5, 6],
  [0b111110, 6, 7],
  [0b1111110, 7, 8],
  [0b11111110, 8, 9],
  [0b111111110, 9, 10],
];
const DC_CHR_RAW = [
  [0b00, 2, 0],
  [0b01, 2, 1],
  [0b10, 2, 2],
  [0b110, 3, 3],
  [0b1110, 4, 4],
  [0b11110, 5, 5],
  [0b111110, 6, 6],
  [0b1111110, 7, 7],
  [0b11111110, 8, 8],
  [0b111111110, 9, 9],
  [0b1111111110, 10, 10],
];
function buildDcLut(raw) {
  const lut = new Int32Array(1024);
  lut.fill(-1);
  for (const [code, bits, size] of raw) {
    const shift = 10 - bits;
    const start = code << shift;
    const end = start + (1 << shift);
    const packed = (bits << 8) | size;
    for (let i = start; i < end; i++) lut[i] = packed;
  }
  return lut;
}
export const DC_LUM_LUT = buildDcLut(DC_LUM_RAW);
export const DC_CHR_LUT = buildDcLut(DC_CHR_RAW);

// Build fast 16-bit lookup table (256 KB).
// Value packing: (bits << 16) | (run << 8) | level.
// Special values: -1 = invalid, -2 = EOB (2 bits: 10), -3 = ESCAPE (6 bits: 000001).
export const VLC_LUT = new Int32Array(65536);
VLC_LUT.fill(-1);
for (let i = 0; i < 65536; i++) {
  const top2 = i >>> 14;
  if (top2 === 0b10) {
    VLC_LUT[i] = -2; // EOB
  } else if ((i >>> 10) === 0b000001) {
    VLC_LUT[i] = -3; // ESCAPE
  }
}
for (const [code, bits, run, level] of AC_VLC_RAW) {
  const shift = 16 - bits;
  const start = code << shift;
  const end = start + (1 << shift);
  const packed = (bits << 16) | (run << 8) | level;
  for (let i = start; i < end; i++) {
    VLC_LUT[i] = packed;
  }
}

// Precomputed constants for fast 8-point separable Loeffler (LLM) butterfly IDCT.
// Both 1D passes share an implicit sqrt(2) scale factor absorbed into COL_SCALE = 0.125 (1/8),
// giving exact orthonormal parity with the reference 8x8 cosine IDCT at a fraction of the multiplies.
const IDCT_DC_ROW = 1.0;
const IDCT_DC_COL = 0.125;
const IDCT_C6_S2 = Math.SQRT2 * Math.cos((6 * Math.PI) / 16); // 0.541196100146197
const IDCT_S6_S2 = Math.SQRT2 * Math.sin((6 * Math.PI) / 16); // 1.3065629648763766
const IDCT_C1_S2 = Math.SQRT2 * Math.cos(Math.PI / 16);       // 1.3870398453221475
const IDCT_S1_S2 = Math.SQRT2 * Math.sin(Math.PI / 16);       // 0.27589937928294306
const IDCT_C3_S2 = Math.SQRT2 * Math.cos((3 * Math.PI) / 16); // 1.1758756024193586
const IDCT_S3_S2 = Math.SQRT2 * Math.sin((3 * Math.PI) / 16); // 0.7856949583871022

// Module-level reusable scratch buffers (eliminates per-frame GC churn on mobile).
// Float32Array preserves fractional AC coefficients when qscale is not a multiple of 8.
const SCRATCH_COEFF = new Float32Array(64);
const SCRATCH_TMP = new Float32Array(64);
const SCRATCH_CR = new Float32Array(64);
const SCRATCH_CB = new Float32Array(64);
const SCRATCH_Y0 = new Float32Array(64);
const SCRATCH_Y1 = new Float32Array(64);
const SCRATCH_Y2 = new Float32Array(64);
const SCRATCH_Y3 = new Float32Array(64);
const SCRATCH_YBLOCKS = [SCRATCH_Y0, SCRATCH_Y1, SCRATCH_Y2, SCRATCH_Y3];
const SCRATCH_DC = new Int32Array(3);
const SCRATCH_QTAB = new Float32Array(64);
let SCRATCH_QSCALE = -1;

function getQscaleTable(qscale) {
  if (SCRATCH_QSCALE !== qscale) {
    const s = qscale * 0.125;
    for (let i = 0; i < 64; i++) SCRATCH_QTAB[i] = ZIGZAG_IQ[i] * s;
    SCRATCH_QSCALE = qscale;
  }
  return SCRATCH_QTAB;
}

// Fast separable 8x8 float butterfly IDCT (input: 64-element dequantized 8x8 matrix, output: 64 spatial pixels).
function idct8x8(block, tmp, out) {
  // 1D IDCT on rows (output scaled by sqrt(2) * 2 = 2*sqrt(2) relative to orthonormal IDCT).
  for (let y = 0; y < 8; y++) {
    const r = y * 8;
    const d0 = block[r];
    const d1 = block[r + 1];
    const d2 = block[r + 2];
    const d3 = block[r + 3];
    const d4 = block[r + 4];
    const d5 = block[r + 5];
    const d6 = block[r + 6];
    const d7 = block[r + 7];

    if (d1 === 0 && d2 === 0 && d3 === 0 && d4 === 0 && d5 === 0 && d6 === 0 && d7 === 0) {
      const dc = d0 * IDCT_DC_ROW;
      tmp[r] = dc; tmp[r + 1] = dc; tmp[r + 2] = dc; tmp[r + 3] = dc;
      tmp[r + 4] = dc; tmp[r + 5] = dc; tmp[r + 6] = dc; tmp[r + 7] = dc;
      continue;
    }

    // Even part
    const s0 = d0 + d4;
    const s1 = d0 - d4;
    const s2 = d2 * IDCT_S6_S2 + d6 * IDCT_C6_S2;
    const s3 = d2 * IDCT_C6_S2 - d6 * IDCT_S6_S2;
    const p0 = s0 + s2;
    const p1 = s1 + s3;
    const p2 = s1 - s3;
    const p3 = s0 - s2;

    // Odd part
    const q0 = d1 * IDCT_C1_S2 + d3 * IDCT_C3_S2 + d5 * IDCT_S3_S2 + d7 * IDCT_S1_S2;
    const q1 = d1 * IDCT_C3_S2 - d3 * IDCT_S1_S2 - d5 * IDCT_C1_S2 - d7 * IDCT_S3_S2;
    const q2 = d1 * IDCT_S3_S2 - d3 * IDCT_C1_S2 + d5 * IDCT_S1_S2 + d7 * IDCT_C3_S2;
    const q3 = d1 * IDCT_S1_S2 - d3 * IDCT_S3_S2 + d5 * IDCT_C3_S2 - d7 * IDCT_C1_S2;

    tmp[r]     = p0 + q0;
    tmp[r + 1] = p1 + q1;
    tmp[r + 2] = p2 + q2;
    tmp[r + 3] = p3 + q3;
    tmp[r + 4] = p3 - q3;
    tmp[r + 5] = p2 - q2;
    tmp[r + 6] = p1 - q1;
    tmp[r + 7] = p0 - q0;
  }

  // 1D IDCT on columns (final * 0.125 cancels the 2*sqrt(2) factor from both passes).
  for (let x = 0; x < 8; x++) {
    const d0 = tmp[x];
    const d1 = tmp[8 + x];
    const d2 = tmp[16 + x];
    const d3 = tmp[24 + x];
    const d4 = tmp[32 + x];
    const d5 = tmp[40 + x];
    const d6 = tmp[48 + x];
    const d7 = tmp[56 + x];

    if (d1 === 0 && d2 === 0 && d3 === 0 && d4 === 0 && d5 === 0 && d6 === 0 && d7 === 0) {
      const dc = d0 * IDCT_DC_COL;
      out[x]      = dc; out[8 + x]  = dc; out[16 + x] = dc; out[24 + x] = dc;
      out[32 + x] = dc; out[40 + x] = dc; out[48 + x] = dc; out[56 + x] = dc;
      continue;
    }

    // Even part
    const s0 = d0 + d4;
    const s1 = d0 - d4;
    const s2 = d2 * IDCT_S6_S2 + d6 * IDCT_C6_S2;
    const s3 = d2 * IDCT_C6_S2 - d6 * IDCT_S6_S2;
    const p0 = s0 + s2;
    const p1 = s1 + s3;
    const p2 = s1 - s3;
    const p3 = s0 - s2;

    // Odd part
    const q0 = d1 * IDCT_C1_S2 + d3 * IDCT_C3_S2 + d5 * IDCT_S3_S2 + d7 * IDCT_S1_S2;
    const q1 = d1 * IDCT_C3_S2 - d3 * IDCT_S1_S2 - d5 * IDCT_C1_S2 - d7 * IDCT_S3_S2;
    const q2 = d1 * IDCT_S3_S2 - d3 * IDCT_C1_S2 + d5 * IDCT_S1_S2 + d7 * IDCT_C3_S2;
    const q3 = d1 * IDCT_S1_S2 - d3 * IDCT_S3_S2 + d5 * IDCT_C3_S2 - d7 * IDCT_C1_S2;

    out[x]      = (p0 + q0) * IDCT_DC_COL;
    out[8 + x]  = (p1 + q1) * IDCT_DC_COL;
    out[16 + x] = (p2 + q2) * IDCT_DC_COL;
    out[24 + x] = (p3 + q3) * IDCT_DC_COL;
    out[32 + x] = (p3 - q3) * IDCT_DC_COL;
    out[40 + x] = (p2 - q2) * IDCT_DC_COL;
    out[48 + x] = (p1 - q1) * IDCT_DC_COL;
    out[56 + x] = (p0 - q0) * IDCT_DC_COL;
  }
}

function clampByte(v) {
  return v <= 0 ? 0 : (v >= 255 ? 255 : (v + 0.5) | 0);
}

/**
 * Check whether a byte slice begins with a valid PS1 MDEC BS v2/v3 header.
 */
export function parseBsHeader(bytes, offset = 0) {
  if (!bytes || offset + 8 > bytes.length) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  const sizeWords = dv.getUint16(0, true);
  const magic = dv.getUint16(2, true);
  const qscale = dv.getUint16(4, true);
  const version = dv.getUint16(6, true);
  if (magic !== 0x3800) return null;
  if (version !== 2 && version !== 3) return null;
  if (qscale < 1 || qscale > 63 || sizeWords < 4) return null;
  return { sizeWords, magic, qscale, version };
}

export class HalfwordBitReader {
  constructor(bytes, byteOffset, byteLength) {
    this.bytes = bytes;
    this.pos = byteOffset;
    this.end = byteOffset + byteLength;
    this.totalBits = Math.max(0, byteLength) * 8;
    this.bitBuf = 0;
    this.bitCount = 0;
    this.bitsRead = 0;
    this.eofPadBits = 0;
  }

  ensure(n) {
    while (this.bitCount < n) {
      let hw = 0;
      if (this.pos + 1 < this.end) {
        hw = this.bytes[this.pos] | (this.bytes[this.pos + 1] << 8);
        this.pos += 2;
      } else if (this.pos < this.end) {
        hw = this.bytes[this.pos++];
        this.eofPadBits += 8;
      } else {
        this.bitBuf = (this.bitBuf << 16);
        this.bitCount += 16;
        this.eofPadBits += 16;
        return false;
      }
      this.bitBuf = (this.bitBuf << 16) | hw;
      this.bitCount += 16;
    }
    return true;
  }

  peek16() {
    this.ensure(16);
    return (this.bitBuf >>> (this.bitCount - 16)) & 0xFFFF;
  }

  peekBits(n) {
    this.ensure(n);
    return (this.bitBuf >>> (this.bitCount - n)) & ((1 << n) - 1);
  }

  skip(n) {
    this.bitCount -= n;
    this.bitsRead += n;
  }

  readBits(n) {
    this.ensure(n);
    this.bitCount -= n;
    this.bitsRead += n;
    return (this.bitBuf >>> this.bitCount) & ((1 << n) - 1);
  }

  eof() {
    return this.pos >= this.end;
  }

  eofConsumed() {
    return this.bitsRead >= this.totalBits;
  }
}

function signExtend10(v) {
  return (v & 0x200) ? (v - 0x400) : v;
}

function decodeBlock(br, qTab, blockOut, version = 2, dcState = null, dcIndex = 0) {
  if (br.eofConsumed() || (br.pos >= br.end && br.bitCount <= 0)) return 0;

  if (version === 3) {
    const lut = dcIndex === 2 ? DC_LUM_LUT : DC_CHR_LUT;
    const entryDc = lut[br.peekBits(10)];
    if (entryDc < 0) return 0;
    const dcBits = entryDc >>> 8;
    const dcSize = entryDc & 0xFF;
    br.skip(dcBits);
    let diff = 0;
    if (dcSize > 0) {
      const val = br.readBits(dcSize);
      diff = val < (1 << (dcSize - 1)) ? (val - (1 << dcSize) + 1) : val;
    }
    const dcVal = dcState ? (dcState[dcIndex] += diff) : diff;
    // BS v3 differential DC is 8-bit signed ([-128..127]); idct8x8 scales DC by 0.125, so * 8 yields exact pixel offset.
    blockOut[0] = dcVal * 8;
  } else {
    const dcRaw = br.readBits(10);
    const dc = (dcRaw & 0x200) ? (dcRaw - 0x400) : dcRaw;
    // PSX MDEC BS v2 DC scaling: dc * iq[0] (2) -> spatial offset scaled by 1/8 inside standard IDCT.
    blockOut[0] = dc * 2;
  }

  // Fast DC-only early exit: avoid clearing blockOut[1..63] and skip full 8x8 IDCT.
  const firstEntry = VLC_LUT[br.peek16()];
  if (firstEntry === -2) {
    br.skip(2);
    return 1;
  }

  blockOut.fill(0, 1);
  let idx = 0;
  let entry = firstEntry;
  for (let guard = 0; guard < 66; guard++) {
    if (guard > 0) entry = VLC_LUT[br.peek16()];
    if (entry === -2) {
      br.skip(2);
      return 2;
    }
    if (entry === -3) {
      // ESCAPE ('000001' + 6-bit run + 10-bit signed level)
      br.skip(6);
      const run = br.readBits(6);
      const lvlRaw = br.readBits(10);
      const lvl = (lvlRaw & 0x200) ? (lvlRaw - 0x400) : lvlRaw;
      idx += run + 1;
      if (idx >= 64) return 0;
      blockOut[ZAGZIG[idx]] = lvl * qTab[idx];
      continue;
    }
    if (entry === -1) {
      return 0;
    }
    const bits = entry >>> 16;
    const run = (entry >>> 8) & 0xFF;
    const mag = entry & 0xFF;
    br.skip(bits);
    const sign = br.readBits(1);
    const lvl = sign ? -mag : mag;
    idx += run + 1;
    if (idx >= 64) return 0;
    blockOut[ZAGZIG[idx]] = lvl * qTab[idx];
  }
  return 0;
}

const DEFAULT_CANDIDATES = [
  [640, 480],
  [512, 480],
  [320, 240],
  [256, 256],
  [640, 240],
  [512, 240],
  [320, 224],
  [256, 240],
];

/**
 * Decode a standalone or frame-extracted PSX MDEC BS v2/v3 bitstream into RGBA pixels.
 * @param {Uint8Array} bsBytes Raw BS bytes starting with [u16 sizeWords, u16 0x3800, u16 qscale, u16 version].
 * @param {number} width Target pixel width (multiple of 16).
 * @param {number} height Target pixel height (multiple of 16).
 * @param {object} [opts]
 * @returns {{ width: number, height: number, qscale: number, version: number, rgba: Uint8ClampedArray, mbDecoded: number, mbTotal: number, bytesUsed: number, ok: boolean } | null}
 */
export function decodeMdecBsToRgba(bsBytes, width, height, opts = {}) {
  const hdr = parseBsHeader(bsBytes, 0);
  if (!hdr) return null;
  if (!width || !height || (width & 15) !== 0 || (height & 15) !== 0) return null;

  const mbW = width >> 4;
  const mbH = height >> 4;
  const mbTotal = mbW * mbH;

  // Header is 8 bytes; stream words are little-endian u16 halfwords starting at offset 8.
  const br = new HalfwordBitReader(bsBytes, 8, bsBytes.length - 8);
  const rgbaLen = width * height * 4;
  const rgba = (opts.outRgba instanceof Uint8ClampedArray && opts.outRgba.length === rgbaLen)
    ? opts.outRgba
    : new Uint8ClampedArray(rgbaLen);

  const coeff = SCRATCH_COEFF;
  const tmp = SCRATCH_TMP;
  const cr = SCRATCH_CR;
  const cb = SCRATCH_CB;
  const yBlocks = SCRATCH_YBLOCKS;
  const qTab = getQscaleTable(hdr.qscale);
  const rowBytes = width * 4;

  const strict = Boolean(opts.strict);
  let dcState = null;
  if (hdr.version === 3) {
    SCRATCH_DC[0] = 0;
    SCRATCH_DC[1] = 0;
    SCRATCH_DC[2] = 0;
    dcState = SCRATCH_DC;
  }
  let mbDecoded = 0;
  let ok = true;

  // PS1 MDEC BS v2/v3 decodes macroblocks in column-major order (X outer, Y inner).
  outer: for (let mx = 0; mx < mbW; mx++) {
    for (let my = 0; my < mbH; my++) {
      let rc = decodeBlock(br, qTab, coeff, hdr.version, dcState, 0);
      if (!rc) { ok = false; if (strict) break outer; break outer; }
      if (rc === 1) cr.fill(coeff[0] * 0.125);
      else idct8x8(coeff, tmp, cr);

      rc = decodeBlock(br, qTab, coeff, hdr.version, dcState, 1);
      if (!rc) { ok = false; if (strict) break outer; break outer; }
      if (rc === 1) cb.fill(coeff[0] * 0.125);
      else idct8x8(coeff, tmp, cb);

      for (let yb = 0; yb < 4; yb++) {
        rc = decodeBlock(br, qTab, coeff, hdr.version, dcState, 2);
        if (!rc) { ok = false; if (strict) break outer; break outer; }
        if (rc === 1) yBlocks[yb].fill(coeff[0] * 0.125);
        else idct8x8(coeff, tmp, yBlocks[yb]);
      }

      const px0 = mx << 4;
      const py0 = my << 4;
      // Process in 2x2 pixel cells sharing a single Cr/Cb chroma pair.
      for (let ly = 0; ly < 16; ly += 2) {
        const yRowBase = (py0 + ly) * width + px0;
        const cRow = (ly >> 1) * 8;
        const byBase = (ly & 8) ? 2 : 0;
        const ylOff = (ly & 7) * 8;
        for (let lx = 0; lx < 16; lx += 2) {
          const yBlk = yBlocks[byBase + (lx >> 3)];
          const cIdx = cRow + (lx >> 1);
          const crVal = cr[cIdx];
          const cbVal = cb[cIdx];

          const rCr = 1.402 * crVal;
          const gCbCr = -0.344136 * cbVal - 0.714136 * crVal;
          const bCb = 1.772 * cbVal;

          const yi0 = ylOff + (lx & 7);
          const y00 = yBlk[yi0] + 128;
          const y01 = yBlk[yi0 + 1] + 128;
          const y10 = yBlk[yi0 + 8] + 128;
          const y11 = yBlk[yi0 + 9] + 128;

          const di00 = (yRowBase + lx) * 4;
          rgba[di00] = clampByte(y00 + rCr);
          rgba[di00 + 1] = clampByte(y00 + gCbCr);
          rgba[di00 + 2] = clampByte(y00 + bCb);
          rgba[di00 + 3] = 255;

          const di01 = di00 + 4;
          rgba[di01] = clampByte(y01 + rCr);
          rgba[di01 + 1] = clampByte(y01 + gCbCr);
          rgba[di01 + 2] = clampByte(y01 + bCb);
          rgba[di01 + 3] = 255;

          const di10 = di00 + rowBytes;
          rgba[di10] = clampByte(y10 + rCr);
          rgba[di10 + 1] = clampByte(y10 + gCbCr);
          rgba[di10 + 2] = clampByte(y10 + bCb);
          rgba[di10 + 3] = 255;

          const di11 = di10 + 4;
          rgba[di11] = clampByte(y11 + rCr);
          rgba[di11 + 1] = clampByte(y11 + gCbCr);
          rgba[di11 + 2] = clampByte(y11 + bCb);
          rgba[di11 + 3] = 255;
        }
      }
      mbDecoded++;
    }
  }

  const bytesConsumed = Math.min(bsBytes.length, 8 + Math.ceil(br.bitsRead / 16) * 2);
  return {
    width,
    height,
    qscale: hdr.qscale,
    version: hdr.version,
    sizeWords: hdr.sizeWords,
    rgba,
    mbDecoded,
    mbTotal,
    bytesUsed: bytesConsumed,
    ok: ok && mbDecoded === mbTotal,
  };
}

/**
 * Probe a BS v2/v3 bitstream against candidate dimensions and return the best match.
 * Uses lightweight syntax-only measurement (no IDCT/RGBA allocation per candidate)
 * and decodes RGBA exactly once for the winning resolution.
 */
export function probeAndDecodeBs(bsBytes, candidates = DEFAULT_CANDIDATES) {
  const hdr = parseBsHeader(bsBytes, 0);
  if (!hdr) return null;
  let best = null;
  for (const [w, h] of candidates) {
    if (!w || !h || (w & 15) !== 0 || (h & 15) !== 0) continue;
    const mbTotal = (w >> 4) * (h >> 4);
    const measured = measureBsStreamBytes(bsBytes, 0, mbTotal);
    if (!measured || measured.mbs !== mbTotal || measured.bytes > bsBytes.length) continue;
    const remaining = bsBytes.length - measured.bytes;
    if (!best || remaining < best.remaining) {
      best = { w, h, remaining };
    }
    if (remaining >= 0 && remaining <= 64) {
      const exact = decodeMdecBsToRgba(bsBytes, w, h, { strict: true });
      if (exact?.ok) return exact;
    }
  }
  if (best) {
    const res = decodeMdecBsToRgba(bsBytes, best.w, best.h, { strict: true });
    if (res?.ok) return res;
  }
  // Fallback: return first candidate partially decoded so caller sees diagnostics.
  const [fw, fh] = candidates[0] || [640, 480];
  return decodeMdecBsToRgba(bsBytes, fw, fh, { strict: false });
}

/**
 * Compute exact byte length of a BS v2/v3 stream by fast-parsing its macroblocks (no IDCT).
 */
export function measureBsStreamBytes(bsBytes, offset, maxMacroblocks = 1200) {
  const hdr = parseBsHeader(bsBytes, offset);
  if (!hdr) return null;
  const br = new HalfwordBitReader(bsBytes, offset + 8, bsBytes.length - offset - 8);
  const qTab = getQscaleTable(hdr.qscale);
  let dcState = null;
  if (hdr.version === 3) {
    SCRATCH_DC[0] = 0;
    SCRATCH_DC[1] = 0;
    SCRATCH_DC[2] = 0;
    dcState = SCRATCH_DC;
  }
  let mbs = 0;
  const dummy = SCRATCH_COEFF;
  for (; mbs < maxMacroblocks; mbs++) {
    let ok = true;
    for (let b = 0; b < 6; b++) {
      const dcIdx = b < 2 ? b : 2;
      if (!decodeBlock(br, qTab, dummy, hdr.version, dcState, dcIdx)) { ok = false; break; }
    }
    if (!ok) break;
  }
  return { mbs, bytes: 8 + Math.ceil(br.bitsRead / 16) * 2, hdr };
}

/**
 * Decode a PSX MDEC BS v2/v3 bitstream directly into planar YUV 4:2:0 (I420: Y, U/Cb, V/Cr).
 * Skips CPU YCbCr->RGBA conversion and cuts output size by 2.67x vs RGBA (ready for WebCodecs
 * VideoFrame({ format: 'I420' }) or WebGL2 GPU YUV shader upload).
 */
export function decodeMdecBsToI420(bsBytes, width, height, opts = {}) {
  const hdr = parseBsHeader(bsBytes, 0);
  if (!hdr) return null;
  if (!width || !height || (width & 15) !== 0 || (height & 15) !== 0) return null;

  const mbW = width >> 4;
  const mbH = height >> 4;
  const mbTotal = mbW * mbH;
  const chromaW = width >> 1;
  const chromaH = height >> 1;
  const ySize = width * height;
  const uvSize = chromaW * chromaH;
  const totalSize = ySize + uvSize * 2;

  const i420 = (opts.outI420 instanceof Uint8Array && opts.outI420.length === totalSize)
    ? opts.outI420
    : new Uint8Array(totalSize);
  const yPlane = i420.subarray(0, ySize);
  const uPlane = i420.subarray(ySize, ySize + uvSize);
  const vPlane = i420.subarray(ySize + uvSize, totalSize);

  const br = new HalfwordBitReader(bsBytes, 8, bsBytes.length - 8);
  const coeff = SCRATCH_COEFF;
  const tmp = SCRATCH_TMP;
  const cr = SCRATCH_CR;
  const cb = SCRATCH_CB;
  const yBlocks = SCRATCH_YBLOCKS;
  const qTab = getQscaleTable(hdr.qscale);

  const strict = Boolean(opts.strict);
  let dcState = null;
  if (hdr.version === 3) {
    SCRATCH_DC[0] = 0;
    SCRATCH_DC[1] = 0;
    SCRATCH_DC[2] = 0;
    dcState = SCRATCH_DC;
  }
  let mbDecoded = 0;
  let ok = true;

  outer: for (let mx = 0; mx < mbW; mx++) {
    for (let my = 0; my < mbH; my++) {
      let rc = decodeBlock(br, qTab, coeff, hdr.version, dcState, 0);
      if (!rc) { ok = false; if (strict) break outer; break outer; }
      if (rc === 1) cr.fill(coeff[0] * 0.125);
      else idct8x8(coeff, tmp, cr);

      rc = decodeBlock(br, qTab, coeff, hdr.version, dcState, 1);
      if (!rc) { ok = false; if (strict) break outer; break outer; }
      if (rc === 1) cb.fill(coeff[0] * 0.125);
      else idct8x8(coeff, tmp, cb);

      for (let yb = 0; yb < 4; yb++) {
        rc = decodeBlock(br, qTab, coeff, hdr.version, dcState, 2);
        if (!rc) { ok = false; if (strict) break outer; break outer; }
        if (rc === 1) yBlocks[yb].fill(coeff[0] * 0.125);
        else idct8x8(coeff, tmp, yBlocks[yb]);
      }

      const cx0 = mx << 3;
      const cy0 = my << 3;
      for (let ry = 0; ry < 8; ry++) {
        const cDst = (cy0 + ry) * chromaW + cx0;
        const cSrc = ry * 8;
        for (let rx = 0; rx < 8; rx++) {
          uPlane[cDst + rx] = clampByte(cb[cSrc + rx] + 128);
          vPlane[cDst + rx] = clampByte(cr[cSrc + rx] + 128);
        }
      }

      const px0 = mx << 4;
      const py0 = my << 4;
      for (let yb = 0; yb < 4; yb++) {
        const blk = yBlocks[yb];
        const bx = px0 + ((yb & 1) << 3);
        const by = py0 + ((yb & 2) << 2);
        for (let ry = 0; ry < 8; ry++) {
          const yDst = (by + ry) * width + bx;
          const ySrc = ry * 8;
          for (let rx = 0; rx < 8; rx++) {
            yPlane[yDst + rx] = clampByte(blk[ySrc + rx] + 128);
          }
        }
      }

      mbDecoded++;
    }
  }

  const bytesConsumed = Math.min(bsBytes.length, 8 + Math.ceil(br.bitsRead / 16) * 2);
  return {
    width,
    height,
    qscale: hdr.qscale,
    version: hdr.version,
    sizeWords: hdr.sizeWords,
    i420,
    yPlane,
    uPlane,
    vPlane,
    mbDecoded,
    mbTotal,
    bytesUsed: bytesConsumed,
    ok: ok && mbDecoded === mbTotal,
  };
}

