/**
 * Pure zero-DOM PSX worker codec bridge (loaded dynamically by RDK.PG mediaWorker.js).
 * Single source of truth: reuses ./video/mdec.js, ./video/mdec_transcode.js, and ./audio/spu_xa.js with zero duplication.
 */
import { decodeMdecBsToRgba, decodeMdecBsToI420, probeAndDecodeBs } from './video/mdec.js';
import { transcodeMdecBsToJpeg } from './video/mdec_transcode.js';
import { decodeXaSectors as decodeXaSectorsCore, encodeWavFromPcm } from './audio/spu_xa.js';

export { encodeWavFromPcm };

/**
 * Decode MDEC BS v2/v3 bitstream bytes to a transferable RGBA result object.
 */
export function decodeMdecBs(buffer, { width, height, candidates } = {}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  if (!bytes.length) return null;
  const decoded = (width > 0 && height > 0)
    ? decodeMdecBsToRgba(bytes, width, height, { strict: false })
    : probeAndDecodeBs(bytes, candidates);
  if (!decoded || !decoded.rgba) return null;
  const rgbaBuffer = decoded.rgba.buffer.byteLength === decoded.rgba.byteLength && decoded.rgba.byteOffset === 0
    ? decoded.rgba.buffer
    : decoded.rgba.slice().buffer;
  return {
    width: decoded.width,
    height: decoded.height,
    qscale: decoded.qscale,
    version: decoded.version,
    sizeWords: decoded.sizeWords,
    mbDecoded: decoded.mbDecoded,
    mbTotal: decoded.mbTotal,
    bytesUsed: decoded.bytesUsed,
    ok: decoded.ok,
    rgbaBuffer,
  };
}

/**
 * Decode MDEC BS v2/v3 bitstream bytes directly to transferable planar YUV 4:2:0 (I420).
 */
export function decodeMdecBsI420(buffer, { width, height } = {}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  if (!bytes.length || !(width > 0 && height > 0)) return null;
  const decoded = decodeMdecBsToI420(bytes, width, height, { strict: false });
  if (!decoded || !decoded.i420) return null;
  const i420Buffer = decoded.i420.buffer.byteLength === decoded.i420.byteLength && decoded.i420.byteOffset === 0
    ? decoded.i420.buffer
    : decoded.i420.slice().buffer;
  return {
    width: decoded.width,
    height: decoded.height,
    qscale: decoded.qscale,
    version: decoded.version,
    ok: decoded.ok,
    i420Buffer,
  };
}

/**
 * Zero-IDCT DCT-domain transcode of MDEC BS v2/v3 to Baseline JPEG bytes (transferable).
 */
export function transcodeMdecBsJpeg(buffer, { width, height } = {}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  if (!bytes.length || !(width > 0 && height > 0)) return null;
  const res = transcodeMdecBsToJpeg(bytes, width, height);
  if (!res || !res.jpeg?.byteLength) return null;
  const jpegBuffer = res.jpeg.buffer.byteLength === res.jpeg.byteLength && res.jpeg.byteOffset === 0
    ? res.jpeg.buffer
    : res.jpeg.slice().buffer;
  return {
    width: res.width,
    height: res.height,
    qscale: res.qscale,
    version: res.version,
    losslessAc: res.losslessAc,
    ok: res.ok,
    jpegBuffer,
  };
}

/**
 * Decode raw Mode2 Form 2 CD-XA ADPCM sectors using the single unified decoder in spu_xa.js.
 */
export function decodeXaSectors(buffer, options = {}) {
  const raw = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  return decodeXaSectorsCore(raw, options);
}
