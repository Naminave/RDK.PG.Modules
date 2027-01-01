/**
 * Pure-JS controller demo-input recording parser (config-driven fixed-stride records).
 * Trims incomplete trailing padding bytes automatically.
 */

export const PSX_BUTTON_BITS = [
  [0x0001, 'SELECT'],
  [0x0002, 'L3'],
  [0x0004, 'R3'],
  [0x0008, 'START'],
  [0x0010, 'UP'],
  [0x0020, 'RIGHT'],
  [0x0040, 'DOWN'],
  [0x0080, 'LEFT'],
  [0x0100, 'L2'],
  [0x0200, 'R2'],
  [0x0400, 'L1'],
  [0x0800, 'R1'],
  [0x1000, 'TRIANGLE'],
  [0x2000, 'CIRCLE'],
  [0x4000, 'CROSS'],
  [0x8000, 'SQUARE'],
];

/**
 * Decode a standard PS1 16-bit active-high button mask into readable button labels.
 */
export function formatPsxButtons(mask) {
  const m = Number(mask) & 0xFFFF;
  if (!m) return [];
  const active = [];
  for (const [bit, label] of PSX_BUTTON_BITS) {
    if (m & bit) active.push(label);
  }
  return active;
}

/**
 * Parse a fixed-stride binary demo input stream into frame objects.
 * Default layout matches PlayStation 6-byte pad state: [u16 buttons, u8 rx, u8 ry, u8 lx, u8 ly].
 */
export function parseDemoInput(bytes, cfg = {}) {
  if (!bytes || !bytes.length) {
    return { frameBytes: cfg.frame_bytes ?? 6, frameCount: 0, trailingBytes: 0, totalBytes: 0, frames: [] };
  }
  const frameBytes = Number.isInteger(cfg.frame_bytes) && cfg.frame_bytes >= 2 ? cfg.frame_bytes : 6;
  const frameCount = Math.floor(bytes.length / frameBytes);
  const trailingBytes = bytes.length - frameCount * frameBytes;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = new Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    const off = i * frameBytes;
    const buttons = dv.getUint16(off, true);
    const rx = frameBytes > 2 ? bytes[off + 2] : 128;
    const ry = frameBytes > 3 ? bytes[off + 3] : 128;
    const lx = frameBytes > 4 ? bytes[off + 4] : 128;
    const ly = frameBytes > 5 ? bytes[off + 5] : 128;
    frames[i] = { index: i, buttons, rx, ry, lx, ly };
  }

  return {
    frameBytes,
    frameCount,
    trailingBytes,
    totalBytes: bytes.length,
    frames,
  };
}
