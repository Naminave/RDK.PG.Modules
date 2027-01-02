/**
 * DOM-free parser & serializer for UniversalTranscriptDB ('1.0') and markdown helpers.
 */

export function countWords(text) {
  const clean = String(text || '').trim();
  return clean ? clean.split(/\s+/).length : 0;
}

export function computeTeleprompterDurationMs(text, wpm = 140) {
  const words = countWords(text);
  const safeWpm = Math.max(60, Math.min(320, Number(wpm) || 140));
  return Math.max(2500, Math.round((words / safeWpm) * 60 * 1000));
}

export function extractMarkdownFeatures(markdownText) {
  const text = String(markdownText || '');
  const highlights = [];
  const hlRe = /==([^=\n]+)==/g;
  let m;
  while ((m = hlRe.exec(text)) !== null) {
    highlights.push({ text: m[1].trim(), start: m.index, end: m.index + m[0].length });
  }
  const mermaidBlocks = [];
  const merRe = /```mermaid\s*\r?\n([\s\S]*?)```/gi;
  while ((m = merRe.exec(text)) !== null) {
    mermaidBlocks.push({ code: m[1].trim(), start: m.index, end: m.index + m[0].length });
  }
  return { highlights, mermaidBlocks };
}

export function formatTimecodeMs(ms, sep = ',') {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const h = Math.floor(safe / 3600000);
  const m = Math.floor((safe % 3600000) / 60000);
  const s = Math.floor((safe % 60000) / 1000);
  const rem = safe % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(rem).padStart(3, '0')}`;
}

export function normalizeTranscriptUnit(raw, index = 0) {
  const unit = raw && typeof raw === 'object' ? raw : { text: String(raw || '') };
  const text = String(unit.text ?? unit.content ?? '');
  const features = extractMarkdownFeatures(text);
  const linkedNoteIds = Array.isArray(unit.linkedNoteIds)
    ? [...new Set(unit.linkedNoteIds.map(String).filter(Boolean))]
    : (unit.linkedNoteId ? [String(unit.linkedNoteId)] : []);
  const startMs = Number.isFinite(Number(unit.startMs)) && unit.startMs !== null && unit.startMs !== ''
    ? Math.max(0, Math.round(Number(unit.startMs)))
    : undefined;
  const endMs = Number.isFinite(Number(unit.endMs)) && unit.endMs !== null && unit.endMs !== ''
    ? Math.max(startMs ?? 0, Math.round(Number(unit.endMs)))
    : undefined;
  const translations = unit.translations && typeof unit.translations === 'object' && !Array.isArray(unit.translations)
    ? unit.translations
    : undefined;
  const confidence = Number.isFinite(Number(unit.confidence)) && unit.confidence !== null && unit.confidence !== ''
    ? Math.max(0, Math.min(1, Number(unit.confidence)))
    : undefined;
  const out = {
    id: String(unit.id || unit.uid || `u-${index}`),
    orderIndex: Number.isInteger(unit.orderIndex) ? unit.orderIndex : (Number.isInteger(unit.index) ? unit.index : index),
    text,
    speaker: typeof unit.speaker === 'string' ? unit.speaker.trim() : '',
    tone: typeof unit.tone === 'string' ? unit.tone.trim() : 'neutro',
    narrativeContext: unit.narrativeContext && typeof unit.narrativeContext === 'object' ? unit.narrativeContext : null,
    timecode: typeof unit.timecode === 'string' && unit.timecode.trim()
      ? unit.timecode.trim()
      : (startMs !== undefined && endMs !== undefined ? `${formatTimecodeMs(startMs, '.')} --> ${formatTimecodeMs(endMs, '.')}` : ''),
    teleprompterSpeedWpm: Number(unit.teleprompterSpeedWpm) || 0,
    lipSyncCue: typeof unit.lipSyncCue === 'string' ? unit.lipSyncCue.trim() : '',
    linkedNoteId: unit.linkedNoteId ? String(unit.linkedNoteId) : (linkedNoteIds[0] || ''),
    linkedNoteVersion: Number.isInteger(unit.linkedNoteVersion) ? unit.linkedNoteVersion : undefined,
    linkedNoteIds,
    tags: Array.isArray(unit.tags) ? unit.tags.map(String).filter(Boolean) : [],
    secretGate: unit.secretGate && typeof unit.secretGate === 'object' ? unit.secretGate : null,
    creatorCommentary: unit.creatorCommentary && typeof unit.creatorCommentary === 'object' ? unit.creatorCommentary : null,
    highlights: Array.isArray(unit.highlights) ? unit.highlights : [],
    isMarkdownStandard: unit.isMarkdownStandard !== false,
    inlineHighlights: features.highlights,
    mermaidBlocks: features.mermaidBlocks,
    preservedMetadata: unit.preservedMetadata && typeof unit.preservedMetadata === 'object' ? unit.preservedMetadata : undefined,
  };
  if (startMs !== undefined) out.startMs = startMs;
  if (endMs !== undefined) out.endMs = endMs;
  if (typeof unit.sourceLang === 'string' && unit.sourceLang.trim()) out.sourceLang = unit.sourceLang.trim();
  if (translations) out.translations = translations;
  if (typeof unit.source === 'string' && unit.source.trim()) out.source = unit.source.trim();
  if (confidence !== undefined) out.confidence = confidence;
  return out;
}

export function normalizeUniversalTranscriptDB(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.formatVersion !== '1.0' && !Array.isArray(raw.transcripts)) return null;
  const units = Array.isArray(raw.transcripts)
    ? raw.transcripts.map((u, idx) => normalizeTranscriptUnit(u, idx)).sort((a, b) => a.orderIndex - b.orderIndex)
    : [];
  return {
    formatVersion: '1.0',
    suiteOrigin: String(raw.suiteOrigin || 'Universal'),
    exportedAt: String(raw.exportedAt || new Date().toISOString()),
    projectTitle: String(raw.projectTitle || 'Untitled Work'),
    author: String(raw.author || ''),
    boardId: String(raw.boardId || 'board-1'),
    boardTitle: String(raw.boardTitle || raw.boardId || 'Board 1'),
    sequenceNumber: Number.isInteger(raw.sequenceNumber) ? raw.sequenceNumber : 1,
    videoRef: typeof raw.videoRef === 'string' ? raw.videoRef.trim() : '',
    sourceLang: typeof raw.sourceLang === 'string' ? raw.sourceLang.trim() : '',
    glossary: raw.glossary && typeof raw.glossary === 'object' && !Array.isArray(raw.glossary) ? raw.glossary : undefined,
    timeTransition: raw.timeTransition || null,
    isReserved: Boolean(raw.isReserved),
    reservedReason: typeof raw.reservedReason === 'string' ? raw.reservedReason : '',
    transcripts: units,
    preservedCustomFields: raw.preservedCustomFields && typeof raw.preservedCustomFields === 'object'
      ? raw.preservedCustomFields
      : undefined,
  };
}

function resolveCueText(unit, lang = '') {
  if (lang && unit?.translations && typeof unit.translations === 'object') {
    const entry = unit.translations[lang];
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
    if (entry && typeof entry.text === 'string' && entry.text.trim()) return entry.text.trim();
  }
  return String(unit?.text || '').trim();
}

export function serializeTranscriptsToSrt(units = [], { lang = '', includeSpeaker = true } = {}) {
  const blocks = [];
  let cursorMs = 0;
  let cueNo = 1;
  for (const unit of (Array.isArray(units) ? units : [])) {
    const body = resolveCueText(unit, lang);
    if (!body) continue;
    const startMs = Number.isFinite(Number(unit.startMs)) ? Math.max(0, Math.round(Number(unit.startMs))) : cursorMs;
    const endMs = Number.isFinite(Number(unit.endMs))
      ? Math.max(startMs + 250, Math.round(Number(unit.endMs)))
      : startMs + computeTeleprompterDurationMs(body, unit.teleprompterSpeedWpm || 150);
    cursorMs = endMs;
    const line = includeSpeaker && unit.speaker ? `[${unit.speaker}] ${body}` : body;
    blocks.push(`${cueNo++}\n${formatTimecodeMs(startMs, ',')} --> ${formatTimecodeMs(endMs, ',')}\n${line}`);
  }
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

export function serializeTranscriptsToVtt(units = [], { lang = '', includeSpeaker = true } = {}) {
  const blocks = ['WEBVTT'];
  let cursorMs = 0;
  for (const unit of (Array.isArray(units) ? units : [])) {
    const body = resolveCueText(unit, lang);
    if (!body) continue;
    const startMs = Number.isFinite(Number(unit.startMs)) ? Math.max(0, Math.round(Number(unit.startMs))) : cursorMs;
    const endMs = Number.isFinite(Number(unit.endMs))
      ? Math.max(startMs + 250, Math.round(Number(unit.endMs)))
      : startMs + computeTeleprompterDurationMs(body, unit.teleprompterSpeedWpm || 150);
    cursorMs = endMs;
    const line = includeSpeaker && unit.speaker ? `<v ${unit.speaker}>${body}` : body;
    blocks.push(`${formatTimecodeMs(startMs, '.')} --> ${formatTimecodeMs(endMs, '.')}\n${line}`);
  }
  return blocks.join('\n\n') + '\n';
}

export function serializeUniversalTranscriptDB(work, board, units) {
  const cleanUnits = units.map((u, idx) => {
    const out = {
      id: u.id,
      orderIndex: Number.isInteger(u.orderIndex) ? u.orderIndex : idx,
      text: u.text,
      isMarkdownStandard: u.isMarkdownStandard !== false,
    };
    if (u.speaker) out.speaker = u.speaker;
    if (u.tone) out.tone = u.tone;
    if (u.narrativeContext) out.narrativeContext = u.narrativeContext;
    if (u.timecode) out.timecode = u.timecode;
    if (Number.isFinite(Number(u.startMs))) out.startMs = Math.max(0, Math.round(Number(u.startMs)));
    if (Number.isFinite(Number(u.endMs))) out.endMs = Math.max(out.startMs ?? 0, Math.round(Number(u.endMs)));
    if (u.sourceLang) out.sourceLang = u.sourceLang;
    if (u.translations && typeof u.translations === 'object') out.translations = u.translations;
    if (u.source) out.source = u.source;
    if (Number.isFinite(Number(u.confidence))) out.confidence = Math.max(0, Math.min(1, Number(u.confidence)));
    if (u.teleprompterSpeedWpm) out.teleprompterSpeedWpm = u.teleprompterSpeedWpm;
    if (u.lipSyncCue) out.lipSyncCue = u.lipSyncCue;
    if (u.linkedNoteId) out.linkedNoteId = u.linkedNoteId;
    if (u.linkedNoteVersion !== undefined) out.linkedNoteVersion = u.linkedNoteVersion;
    if (Array.isArray(u.linkedNoteIds) && u.linkedNoteIds.length) out.linkedNoteIds = [...u.linkedNoteIds];
    if (Array.isArray(u.tags) && u.tags.length) out.tags = [...u.tags];
    if (u.secretGate) out.secretGate = u.secretGate;
    if (u.creatorCommentary) out.creatorCommentary = u.creatorCommentary;
    if (Array.isArray(u.highlights) && u.highlights.length) out.highlights = u.highlights;
    if (u.preservedMetadata) out.preservedMetadata = u.preservedMetadata;
    return out;
  });

  const payload = {
    formatVersion: '1.0',
    suiteOrigin: work?.suiteOrigin || 'Universal',
    exportedAt: new Date().toISOString(),
    projectTitle: work?.title || 'Untitled Work',
    author: work?.author || '',
    boardId: board?.id || 'board-1',
    boardTitle: board?.title || 'Board 1',
    sequenceNumber: Number.isInteger(board?.sequenceNumber) ? board.sequenceNumber : 1,
    transcripts: cleanUnits,
  };
  if (board?.videoRef) payload.videoRef = board.videoRef;
  if (board?.sourceLang || work?.sourceLang) payload.sourceLang = board?.sourceLang || work?.sourceLang;
  if (board?.glossary || work?.glossary) payload.glossary = { ...(work?.glossary || {}), ...(board?.glossary || {}) };
  if (board?.timeTransition) payload.timeTransition = board.timeTransition;
  if (board?.isReserved) payload.isReserved = true;
  if (board?.reservedReason) payload.reservedReason = board.reservedReason;
  if (board?.preservedCustomFields || work?.preservedCustomFields) {
    payload.preservedCustomFields = {
      ...(work?.preservedCustomFields || {}),
      ...(board?.preservedCustomFields || {}),
    };
  }
  return payload;
}
