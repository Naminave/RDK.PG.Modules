/**
 * Pure, DOM-free, renderer-agnostic Warthog M3A & S3D frame/expression policy helpers.
 * Keeps engine-specific UV ordering, expression tables, and auto-blink timing inside
 * RDK.PG.Modules so the RDK.PG host only consumes neutral animation patch contracts.
 */

export const WARTHOG_TRI_UV_ORDER = Object.freeze([0, 1, 2]);
// M3A keeps raw FT4 UV order; M3D & S3D expand their permuted quad as [0, 1, 3, 0, 3, 2].
export const WARTHOG_QUAD_UV_ORDER = Object.freeze([0, 1, 2, 0, 2, 3]);
export const WARTHOG_S3D_QUAD_UV_ORDER = Object.freeze([0, 1, 3, 0, 3, 2]);
export const DEFAULT_M3A_TEXTURE_SIZE = 256;
export const DEFAULT_AUTO_BLINK_CONFIG = Object.freeze({
  periodSec: 3.1,
  openEndSec: 2.56,
  halfEndSec: 2.64,
  closedEndSec: 2.74,
});

export function shouldAdvanceModelAnimation(model, m3aTracks = []) {
  return model?.nFrames > 1
    || (Array.isArray(m3aTracks) && m3aTracks.some((track) => track?.m3a?.nFrames > 1));
}

function buildNormalizedPatches(triRecords, quadRecords, options = {}) {
  const texSize = Number.isFinite(options.textureSize) && options.textureSize > 0
    ? options.textureSize
    : DEFAULT_M3A_TEXTURE_SIZE;
  const quadUvOrder = Array.isArray(options.quadUvOrder) && options.quadUvOrder.length === 6
    ? options.quadUvOrder
    : WARTHOG_QUAD_UV_ORDER;
  const triUvOrder = Array.isArray(options.triUvOrder) && options.triUvOrder.length === 3
    ? options.triUvOrder
    : WARTHOG_TRI_UV_ORDER;

  const patches = [];
  const appendRecords = (records, isQuad) => {
    if (!Array.isArray(records)) return;
    const uvOrder = isQuad ? quadUvOrder : triUvOrder;
    const prefix = isQuad ? 'q' : 't';
    for (const record of records) {
      if (!record || !Array.isArray(record.uv)) continue;
      const uvNormalized = new Array(uvOrder.length * 2);
      for (let i = 0; i < uvOrder.length; i++) {
        const pair = record.uv[uvOrder[i]] || [0, 0];
        uvNormalized[i * 2] = (pair[0] + 0.5) / texSize;
        uvNormalized[i * 2 + 1] = 1 - (pair[1] + 0.5) / texSize;
      }
      patches.push({
        faceKey: `${prefix}:${record.polyIdx}`,
        isQuad,
        polyIdx: record.polyIdx,
        pg: record.pg & 0x1F,
        clut: record.clut,
        uvNormalized,
      });
    }
  };
  appendRecords(triRecords, false);
  appendRecords(quadRecords, true);
  return patches;
}

export function buildM3AFramePatches(m3a, frameIdx, options = {}) {
  if (!m3a || !Array.isArray(m3a.frames) || !m3a.frames.length) return [];
  const fi = Math.max(0, Math.min(m3a.frames.length - 1, Math.trunc(frameIdx)));
  return buildNormalizedPatches(m3a.frames[fi], m3a.quadFrames?.[fi], options);
}

export function buildS3DFramePatches(animation, frameIdx, options = {}) {
  if (!animation || !Array.isArray(animation.frames) || !animation.frames.length) return [];
  const fi = Math.max(0, Math.min(animation.frames.length - 1, Math.trunc(frameIdx)));
  const frame = animation.frames[fi];
  if (!frame) return [];
  return buildNormalizedPatches(frame.triangles, frame.quads, {
    ...options,
    quadUvOrder: Array.isArray(options.quadUvOrder) && options.quadUvOrder.length === 6
      ? options.quadUvOrder
      : WARTHOG_S3D_QUAD_UV_ORDER,
  });
}

function normalizeToken(value) {
  return String(value || '')
    .trim()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .toLowerCase();
}

export function resolveActorExpressionTable(expressionTables, actorOrKey) {
  if (!expressionTables || typeof expressionTables !== 'object') return null;
  const entries = Object.entries(expressionTables).filter(([, tbl]) => Array.isArray(tbl));
  if (!entries.length) return null;

  const explicit = [];
  if (typeof actorOrKey === 'string') {
    explicit.push(actorOrKey);
  } else if (actorOrKey && typeof actorOrKey === 'object') {
    if (actorOrKey.actorInfo?.expression_actor) explicit.push(actorOrKey.actorInfo.expression_actor);
    if (actorOrKey.expression_actor) explicit.push(actorOrKey.expression_actor);
    if (actorOrKey.actorInfo?.label) explicit.push(actorOrKey.actorInfo.label);
    if (actorOrKey.label) explicit.push(actorOrKey.label);
    if (actorOrKey.key) explicit.push(actorOrKey.key);
  }

  for (const candidate of explicit) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (Array.isArray(expressionTables[candidate])) {
      return { actorKey: candidate, table: expressionTables[candidate] };
    }
    const stripped = candidate.replace(/\([^)]*\)/g, '').trim();
    if (stripped && Array.isArray(expressionTables[stripped])) {
      return { actorKey: stripped, table: expressionTables[stripped] };
    }
    const norm = normalizeToken(candidate);
    const byNorm = entries.find(([key]) => normalizeToken(key) === norm);
    if (byNorm) return { actorKey: byNorm[0], table: byNorm[1] };

    // Match word boundaries (e.g. "Tom (Game)") or container key stems (e.g. "CONTOM_000")
    const words = candidate.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    for (const [key, table] of entries) {
      const kLower = normalizeToken(key);
      if (!kLower) continue;
      if (words.includes(kLower)) return { actorKey: key, table };
      const stem = words[0] || '';
      if (stem && (stem === `con${kLower}` || stem.startsWith(kLower))) {
        return { actorKey: key, table };
      }
    }
  }
  return null;
}

export function getActorExpressions(expressionTables, actorOrKey) {
  const resolved = resolveActorExpressionTable(expressionTables, actorOrKey);
  if (!resolved) return { actorKey: null, entries: [] };
  return {
    actorKey: resolved.actorKey,
    entries: resolved.table.map((row, index) => {
      const rawEyes = Array.isArray(row) ? row[0] : null;
      const rawMouth = Array.isArray(row) ? row[1] : null;
      const eyeFrame = rawEyes === 255 || rawEyes == null ? null : rawEyes;
      const mouthFrame = rawMouth === 255 || rawMouth == null ? null : rawMouth;
      return {
        index,
        eyeFrame,
        mouthFrame,
        label: `#${index} (E:${eyeFrame ?? '—'} M:${mouthFrame ?? '—'})`,
      };
    }),
  };
}

export function resolveExpressionFrame(expressionTables, actorOrKey, expressionIndex) {
  const resolved = resolveActorExpressionTable(expressionTables, actorOrKey);
  if (!resolved) return null;
  const table = resolved.table;
  if (!Number.isSafeInteger(expressionIndex) || expressionIndex < 0 || expressionIndex >= table.length) {
    return null;
  }
  const entry = table[expressionIndex];
  if (!Array.isArray(entry) || entry.length < 2) return null;
  const [rawEyes, rawMouth] = entry;
  return {
    eyeFrame: rawEyes === 255 || rawEyes == null ? null : rawEyes,
    mouthFrame: rawMouth === 255 || rawMouth == null ? null : rawMouth,
  };
}

export function resolveAutoBlinkFrame(timeSec, eyesM3a, blinkConfig = null) {
  if (!eyesM3a || (eyesM3a.nFrames ?? 0) < 3 || !Number.isFinite(timeSec)) return null;
  const cfg = { ...DEFAULT_AUTO_BLINK_CONFIG, ...(blinkConfig || {}) };
  const period = Number.isFinite(cfg.periodSec) && cfg.periodSec > 0 ? cfg.periodSec : DEFAULT_AUTO_BLINK_CONFIG.periodSec;
  const phase = ((timeSec % period) + period) % period;
  if (phase > cfg.closedEndSec) return 1;
  if (phase > cfg.halfEndSec) return 2;
  if (phase > cfg.openEndSec) return 1;
  return 0;
}
