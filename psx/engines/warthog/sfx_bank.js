/**
 * Warthog PS1 SFXCSGD sound bank decoder (.SGD + .SMP).
 * Reuses the standard Sony PSX SPU ADPCM decoder from psx/common/audio/spu_xa.js.
 */
import { asciiTag, viewOf } from '../../../core/js/binary_cursor.js';
import { decodeSpuAdpcm } from '../../common/audio/spu_xa.js';

export function decodeSfxBank(sgdBytes, smpBytes, cfg = {}) {
  const magic = cfg.magic || 'SFXCSGD';
  const defaultHz = cfg.default_pitch_hz ?? 11025;
  const blkBytes = cfg.spu_block_bytes ?? 16;
  const endFlag = cfg.end_flag ?? 1;
  if (!sgdBytes || sgdBytes.length < 24 || asciiTag(sgdBytes, 0, magic.length) !== magic) return null;
  const dv = viewOf(sgdBytes);
  const nSfx = dv.getUint16(10, true);
  const nVar = dv.getUint16(12, true);
  const nSmp = dv.getUint16(14, true);
  const varOff = 16 + nSfx * 8;
  const pitches = [];
  for (let i = 0; i < nVar; i++) {
    const vo = varOff + i * 8;
    const rp = vo + 6 <= sgdBytes.length ? dv.getUint16(vo + 4, true) : 0x0400;
    pitches.push(rp >= 0x0100 && rp <= 0x4000 ? Math.round((44100 * rp) / 4096) : defaultHz);
  }
  const chunks = [];
  let start = 0;
  for (let blk = 0; blk < Math.floor(smpBytes.length / blkBytes); blk++) {
    if (smpBytes[blk * blkBytes + 1] & endFlag) {
      chunks.push(smpBytes.subarray(start, (blk + 1) * blkBytes));
      start = (blk + 1) * blkBytes;
    }
  }
  const wavs = chunks.map((ch, idx) => {
    const pcm = decodeSpuAdpcm(ch);
    const hz = pitches[idx] || pitches[0] || defaultHz;
    let h = 0x811c9dc5;
    for (let i = 0; i < ch.length; i++) {
      h ^= ch[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return { idx, hz, frames: pcm.length, durationS: +(pcm.length / hz).toFixed(3), hash: h.toString(16).padStart(8, '0'), pcm };
  });
  return { nSfx, nVar, nSmp, wavs };
}
