/**
 * DOM-free parser for PlotHeadlessSnapshot ('1.0'), raw PlotBookProject JSON,
 * and normalized multi-board PLOTSuite works.
 */
import { normalizeTranscriptUnit } from './transcript_db.js';
import { plotThemeToRdkTheme } from '../themes/plot_theme_adapter.js';

function splitParagraphs(pageText = '') {
  return String(pageText || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function normalizeNote(note, idx = 0) {
  const n = note && typeof note === 'object' ? note : {};
  const attachments = Array.isArray(n.attachments)
    ? n.attachments
        .filter((a) => a && typeof a === 'object' && typeof a.dataUrl === 'string')
        .map((a, aIdx) => ({
          id: String(a.id || `${n.id || idx}-att-${aIdx}`),
          type: a.type === 'audio' ? 'audio' : 'image',
          title: String(a.title || a.id || `Attachment ${aIdx + 1}`),
          dataUrl: a.dataUrl,
          mimeType: String(a.mimeType || (a.type === 'audio' ? 'audio/webm' : 'image/jpeg')),
          sizeBytes: Number(a.sizeBytes) || 0,
          durationSeconds: Number(a.durationSeconds) || 0,
          category: a.category || '',
          createdAt: a.createdAt || '',
          notes: a.notes || '',
        }))
    : [];
  return {
    id: String(n.id || `note-${idx}`),
    title: String(n.title || `Nota ${idx + 1}`),
    content: String(n.content || ''),
    semanticColor: String(n.semanticColor || 'amber'),
    customColorHex: n.customColorHex || '',
    tags: Array.isArray(n.tags) ? n.tags.map(String) : [],
    type: n.type === 'revision' ? 'revision' : 'idea',
    scope: n.scope || 'book',
    bookId: n.bookId || '',
    boardId: n.boardId || '',
    version: Number.isInteger(n.version) ? n.version : 1,
    revisionStatus: n.revisionStatus || '',
    isProtected: Boolean(n.isProtected),
    pinCode: typeof n.pinCode === 'string' ? n.pinCode : '',
    detectedTone: n.detectedTone || '',
    narrativeContext: n.narrativeContext || null,
    attachments,
    participants: Array.isArray(n.participants) ? n.participants : [],
    originRef: n.originRef || null,
    createdAt: n.createdAt || '',
    updatedAt: n.updatedAt || '',
  };
}

function normalizeBoard(rawBoard, idx = 0) {
  const b = rawBoard && typeof rawBoard === 'object' ? rawBoard : {};
  let units = [];
  if (Array.isArray(b.transcripts) && b.transcripts.length) {
    units = b.transcripts.map((u, uIdx) => normalizeTranscriptUnit(u, uIdx));
  } else if (Array.isArray(b.transcriptList) && b.transcriptList.length) {
    units = b.transcriptList.map((txt, uIdx) => {
      const meta = b.transcriptMeta?.[uIdx];
      const links = (b.paragraphLinks || []).filter((l) => l.paragraphIndex === uIdx);
      return normalizeTranscriptUnit({
        id: meta?.uid || `${b.id || 'board'}-t-${uIdx}`,
        orderIndex: uIdx,
        text: txt,
        linkedNoteIds: links.map((l) => l.noteId),
        linkedNoteId: links[0]?.noteId,
      }, uIdx);
    });
  } else if (typeof b.pageText === 'string' && b.pageText.trim()) {
    units = splitParagraphs(b.pageText).map((txt, uIdx) => normalizeTranscriptUnit({
      id: `${b.id || 'board'}-p-${uIdx}`,
      orderIndex: uIdx,
      text: txt,
    }, uIdx));
  }

  return {
    id: String(b.id || `board-${idx + 1}`),
    sequenceNumber: Number.isInteger(b.sequenceNumber) ? b.sequenceNumber : idx + 1,
    title: String(b.title || `Escena ${idx + 1}`),
    sceneLocation: String(b.sceneLocation || ''),
    synopsis: String(b.synopsis || ''),
    causesAndEffects: String(b.causesAndEffects || ''),
    semanticColor: String(b.semanticColor || 'amber'),
    updatedAt: String(b.updatedAt || ''),
    timeTransition: b.timeTransition || null,
    isReserved: Boolean(b.isReserved),
    reservedReason: typeof b.reservedReason === 'string' ? b.reservedReason : '',
    accessControl: b.accessControl && typeof b.accessControl === 'object' ? b.accessControl : null,
    creatorCommentary: b.creatorCommentary && typeof b.creatorCommentary === 'object' ? b.creatorCommentary : null,
    videoRef: typeof b.videoRef === 'string' ? b.videoRef.trim() : '',
    sourceLang: typeof b.sourceLang === 'string' ? b.sourceLang.trim() : '',
    glossary: b.glossary && typeof b.glossary === 'object' && !Array.isArray(b.glossary) ? b.glossary : undefined,
    transcripts: units,
    preservedCustomFields: b.preservedCustomFields || undefined,
  };
}

export function normalizePlotHeadlessWork(raw) {
  if (!raw || typeof raw !== 'object') return null;

  // Case A: PlotHeadlessSnapshot ('1.0')
  if (raw.project && Array.isArray(raw.boards)) {
    const boards = raw.boards.map((b, idx) => normalizeBoard(b, idx))
      .sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    const notes = Array.isArray(raw.notes) ? raw.notes.map((n, idx) => normalizeNote(n, idx)) : [];
    const customThemes = [];
    if (raw.theme && typeof raw.theme === 'object') {
      const converted = plotThemeToRdkTheme(raw.theme);
      if (converted) customThemes.push(converted);
    } else if (raw.activeThemeId) {
      const converted = plotThemeToRdkTheme(raw.activeThemeId);
      if (converted) customThemes.push(converted);
    }
    return {
      sourceKind: raw.schemaVersion ? 'plot-headless-snapshot' : 'plotbook-project',
      schemaVersion: String(raw.schemaVersion || '1.0'),
      suiteOrigin: 'PLOTBook',
      id: String(raw.project.id || raw.activeBookId || 'plotbook-work'),
      title: String(raw.project.title || 'PLOTBook Work'),
      author: String(raw.project.author || ''),
      synopsis: String(raw.project.synopsis || ''),
      activeThemeId: String(raw.activeThemeId || 'workspace-noir'),
      typographyPreset: String(raw.typographyPreset || 'editorial'),
      surfaceDensity: String(raw.surfaceDensity || 'minimal-1px'),
      activeBoardId: String(raw.project.activeBoardId || boards[0]?.id || ''),
      boards,
      notes,
      tagsRegistry: Array.isArray(raw.tagsRegistry) ? raw.tagsRegistry : [],
      themes: customThemes,
      rawOriginal: raw,
    };
  }

  // Case B: Raw PlotBookProject object with top-level boards
  if (Array.isArray(raw.boards) && (raw.title || raw.id)) {
    const boards = raw.boards.map((b, idx) => normalizeBoard(b, idx))
      .sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    const notes = Array.isArray(raw.notes) ? raw.notes.map((n, idx) => normalizeNote(n, idx)) : [];
    return {
      sourceKind: 'plotbook-project',
      schemaVersion: '1.0',
      suiteOrigin: 'PLOTBook',
      id: String(raw.id || 'plotbook-work'),
      title: String(raw.title || 'PLOTBook Work'),
      author: String(raw.author || ''),
      synopsis: String(raw.synopsis || ''),
      activeThemeId: 'workspace-noir',
      typographyPreset: 'editorial',
      surfaceDensity: 'minimal-1px',
      activeBoardId: String(raw.activeBoardId || boards[0]?.id || ''),
      boards,
      notes,
      tagsRegistry: Array.isArray(raw.tagsRegistry) ? raw.tagsRegistry : [],
      themes: [],
      rawOriginal: raw,
    };
  }

  return null;
}
