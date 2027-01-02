/**
 * Universal PLOTSuite parser plugin for RDK.PG (PLOTBook / PLOTTranscript / PLOTThemes).
 * Implements both PLAY (headless/interactive inspection, Reader, Teleprompter, Gate check)
 * and PLOT (editorial updates, gate unlocking, lossless UniversalTranscriptDB / Snapshot export).
 * Contract: { id, version, api_version, platform, canMount(file, cfg), mount(file, cfg) -> session }
 */
import { normalizePlotHeadlessWork } from './parsers/snapshot.js';
import {
  extractMarkdownFeatures,
  normalizeUniversalTranscriptDB,
  serializeUniversalTranscriptDB,
  serializeTranscriptsToSrt,
  serializeTranscriptsToVtt,
  computeTeleprompterDurationMs,
} from './parsers/transcript_db.js';
import { BUILTIN_PLOT_THEME_PRESETS, plotThemeToRdkTheme } from './themes/plot_theme_adapter.js';
import { evaluateBoardAccess, evaluateSecretUnitAccess } from './security/gate_evaluator.js';

const TRANSCRIPT_FIELDS = [
  'id',
  'orderIndex',
  'text',
  'isMarkdownStandard',
  'speaker',
  'tone',
  'narrativeContext',
  'timecode',
  'startMs',
  'endMs',
  'sourceLang',
  'translations',
  'source',
  'confidence',
  'teleprompterSpeedWpm',
  'lipSyncCue',
  'linkedNoteId',
  'linkedNoteVersion',
  'linkedNoteIds',
  'tags',
  'secretGate',
  'creatorCommentary',
  'highlights',
  'preservedMetadata',
];

function mergeEditedTranscript(rawUnit, unit, work, board) {
  const serialized = serializeUniversalTranscriptDB(work, board, [unit]).transcripts[0];
  const merged = rawUnit && typeof rawUnit === 'object' && !Array.isArray(rawUnit) ? { ...rawUnit } : {};
  for (const field of TRANSCRIPT_FIELDS) {
    if (Object.hasOwn(serialized, field)) merged[field] = serialized[field];
    else delete merged[field];
  }
  return merged;
}

function exportEditedSnapshot(work) {
  const snapshot = JSON.parse(JSON.stringify(work.rawOriginal));
  if (Array.isArray(snapshot.transcripts) && work.boards.length === 1) {
    const board = work.boards[0];
    const rawById = new Map(snapshot.transcripts.map((unit) => [String(unit?.id || ''), unit]));
    snapshot.transcripts = board.transcripts.map((unit, index) =>
      mergeEditedTranscript(rawById.get(unit.id) || snapshot.transcripts[index], unit, work, board)
    );
    return snapshot;
  }

  if (Array.isArray(snapshot.boards)) {
    for (const rawBoard of snapshot.boards) {
      const board = work.boards.find((item) => item.id === String(rawBoard?.id || ''));
      if (!board) continue;

      let rawUnits = Array.isArray(rawBoard.transcripts) ? rawBoard.transcripts : [];
      if (!rawUnits.length && Array.isArray(rawBoard.transcriptList)) {
        rawUnits = rawBoard.transcriptList.map((text, index) => ({
          ...(rawBoard.transcriptMeta?.[index] || {}),
          text,
        }));
      }
      const rawById = new Map(rawUnits.map((unit) => [String(unit?.id || unit?.uid || ''), unit]));
      rawBoard.transcripts = board.transcripts.map((unit, index) =>
        mergeEditedTranscript(rawById.get(unit.id) || rawUnits[index], unit, work, board)
      );
      delete rawBoard.transcriptList;
      delete rawBoard.transcriptMeta;
      delete rawBoard.paragraphLinks;
      delete rawBoard.pageText;
    }
  }
  return snapshot;
}

async function readInputJson(fileOrData) {
  if (!fileOrData) throw new Error('Missing PLOTSuite JSON file or snapshot object.');
  if (typeof fileOrData === 'string') {
    return JSON.parse(fileOrData);
  }
  if (typeof fileOrData === 'object' && !(typeof fileOrData.slice === 'function') && !(typeof fileOrData.text === 'function')) {
    if (fileOrData.data && typeof fileOrData.data === 'object') return fileOrData.data;
    if (fileOrData.project || fileOrData.transcripts || fileOrData.boards || fileOrData.tokens) return fileOrData;
  }
  let text = '';
  if (typeof fileOrData.text === 'function') {
    text = await fileOrData.text();
  } else if (typeof fileOrData.slice === 'function') {
    const ab = await fileOrData.slice(0, fileOrData.size).arrayBuffer();
    text = new TextDecoder('utf-8').decode(new Uint8Array(ab));
  } else if (fileOrData instanceof Uint8Array) {
    text = new TextDecoder('utf-8').decode(fileOrData);
  } else {
    throw new Error('Unsupported PLOTSuite input descriptor.');
  }
  return JSON.parse(text);
}

function isPlotSuiteFileDescriptor(file) {
  if (!file) return false;
  if (typeof file === 'object' && !file.name && (file.project || file.transcripts || file.boards || file.tokens)) {
    return true;
  }
  const name = String(file.name || '').toLowerCase();
  const type = String(file.type || '').toLowerCase();
  if (type.includes('json')) return true;
  return (
    name.endsWith('.plotbook.json') ||
    name.endsWith('.plottranscript.json') ||
    name.endsWith('.plottheme.json') ||
    name.endsWith('.json')
  );
}

export const plotsuiteUniversalParser = {
  id: 'plotsuite-universal',
  version: '2.0.3',
  api_version: 1,
  platform: 'plotsuite',

  canMount(file, config) {
    return Boolean(file && config && config.platform === 'plotsuite' && isPlotSuiteFileDescriptor(file));
  },

  async mount(file, config = {}) {
    const raw = await readInputJson(file);
    let disposed = false;
    const unlockedBoards = new Set();
    const unlockedUnits = new Set();
    const unlockedNotes = new Set();
    const assertActive = () => {
      if (disposed) throw new Error(`[${plotsuiteUniversalParser.id}] Session has been disposed.`);
    };

    let work = null;
    const tdb = normalizeUniversalTranscriptDB(raw);
    if (tdb) {
      work = {
        sourceKind: 'universal-transcript-db',
        schemaVersion: tdb.formatVersion,
        suiteOrigin: tdb.suiteOrigin,
        id: tdb.boardId,
        title: tdb.projectTitle,
        author: tdb.author,
        synopsis: '',
        activeThemeId: config.plotsuite?.default_theme || 'workspace-noir',
        typographyPreset: 'editorial',
        surfaceDensity: 'minimal-1px',
        activeBoardId: tdb.boardId,
        boards: [{
          id: tdb.boardId,
          sequenceNumber: tdb.sequenceNumber,
          title: tdb.boardTitle,
          sceneLocation: '',
          synopsis: '',
          causesAndEffects: '',
          semanticColor: 'amber',
          updatedAt: tdb.exportedAt,
          timeTransition: tdb.timeTransition,
          isReserved: tdb.isReserved,
          reservedReason: tdb.reservedReason,
          accessControl: null,
          creatorCommentary: null,
          videoRef: tdb.videoRef || '',
          sourceLang: tdb.sourceLang || '',
          glossary: tdb.glossary,
          transcripts: tdb.transcripts,
          preservedCustomFields: tdb.preservedCustomFields,
        }],
        notes: [],
        tagsRegistry: [],
        themes: [],
        rawOriginal: raw,
      };
    } else {
      work = normalizePlotHeadlessWork(raw);
    }

    if (!work && raw && typeof raw === 'object' && raw.tokens && (raw.id || raw.name)) {
      const converted = plotThemeToRdkTheme(raw);
      work = {
        sourceKind: 'plot-theme',
        schemaVersion: '1.0',
        suiteOrigin: 'PLOTSuite',
        id: converted.id,
        title: converted.label,
        author: converted.author,
        synopsis: String(raw.subtitle || ''),
        activeThemeId: raw.id || converted.id,
        typographyPreset: 'editorial',
        surfaceDensity: 'minimal-1px',
        activeBoardId: 'theme-preview',
        boards: [{
          id: 'theme-preview',
          sequenceNumber: 1,
          title: `${converted.label} — Vista previa de tema`,
          sceneLocation: 'PLOTThemeAdapter',
          synopsis: String(raw.subtitle || ''),
          semanticColor: 'amber',
          updatedAt: new Date().toISOString(),
          transcripts: [{
            id: 'theme-preview-0',
            orderIndex: 0,
            text: `Tema **${converted.label}** importado correctamente mediante \`PLOTThemeAdapter\`.`,
            inlineHighlights: [],
            mermaidBlocks: [],
            linkedNoteIds: [],
            tags: ['theme'],
            isMarkdownStandard: true,
          }],
        }],
        notes: [],
        tagsRegistry: [],
        themes: [converted],
        rawOriginal: raw,
      };
    }

    if (!work) {
      throw new Error('Unrecognized PLOTSuite payload (expected PlotHeadlessSnapshot, UniversalTranscriptDB, PlotBookProject, or PlotThemeDefinition).');
    }

    const themeCatalog = [...BUILTIN_PLOT_THEME_PRESETS.map((p) => plotThemeToRdkTheme(p))];
    for (const custom of (work.themes || [])) {
      if (custom && !themeCatalog.some((t) => t.id === custom.id)) {
        themeCatalog.unshift(custom);
      }
    }

    const getBoard = (boardId) => {
      assertActive();
      if (!boardId) return work.boards.find((b) => b.id === work.activeBoardId) || work.boards[0] || null;
      return work.boards.find((b) => b.id === boardId || String(b.sequenceNumber) === String(boardId)) || null;
    };

    const listResources = () => {
      assertActive();
      const out = [
        { path: 'project.json', name: 'project.json', kind: 'project', size: JSON.stringify(raw).length },
      ];
      for (const b of work.boards) {
        out.push({ path: `boards/${b.id}.plottranscript.json`, name: `${b.title}.plottranscript.json`, kind: 'board', boardId: b.id });
      }
      for (const n of work.notes) {
        out.push({ path: `notes/${n.id}.json`, name: `${n.title}.json`, kind: 'note', noteId: n.id });
        for (const att of (n.attachments || [])) {
          out.push({
            path: `attachments/${n.id}/${att.id}`,
            name: att.title || att.id,
            kind: att.type,
            mimeType: att.mimeType,
            size: att.sizeBytes,
          });
        }
      }
      return out;
    };

    const readResource = async (relPath) => {
      assertActive();
      const p = String(relPath || '');
      const enc = (obj) => new TextEncoder().encode(`${JSON.stringify(obj, null, 2)}\n`);
      if (p === 'project.json') return enc(raw);
      const bMatch = p.match(/^boards\/(.+)\.plottranscript\.json$/);
      if (bMatch) {
        const board = getBoard(bMatch[1]);
        return board ? enc(serializeUniversalTranscriptDB(work, board, board.transcripts)) : null;
      }
      const nMatch = p.match(/^notes\/(.+)\.json$/);
      if (nMatch) {
        const note = work.notes.find((n) => n.id === nMatch[1]);
        return note ? enc(note) : null;
      }
      return null;
    };

    const listMediaAttachments = () => {
      assertActive();
      const items = [];
      for (const n of work.notes) {
        for (const att of (n.attachments || [])) {
          items.push({ ...att, noteId: n.id, noteTitle: n.title });
        }
      }
      return items;
    };

    const listUnifiedAssets = () => {
      assertActive();
      const items = [];
      for (const b of work.boards) {
        const gate = evaluateBoardAccess(b, '', unlockedBoards);
        items.push({
          id: `board:${b.id}`,
          kind: 'transcript',
          format: 'BOARD',
          source: work.suiteOrigin || 'PLOTBook',
          name: `#${String(b.sequenceNumber).padStart(2, '0')} ${b.title}`,
          meta: gate.unlocked
            ? `${b.transcripts.length} units${b.sceneLocation ? ` · ${b.sceneLocation}` : ''}`
            : `Protegido (${gate.mode})`,
          badge: b.isReserved ? 'RESERVADO' : (gate.unlocked ? 'TRANSCRIPT' : 'LOCKED'),
          warn: !gate.unlocked,
          role: 'play',
          ref: b,
        });
      }
      for (const n of work.notes) {
        items.push({
          id: `note:${n.id}`,
          kind: 'note',
          format: (n.type || 'idea').toUpperCase(),
          source: work.suiteOrigin || 'PLOTBook',
          name: n.title,
          meta: `${n.scope || 'book'} · v${n.version || 1}`,
          badge: n.type === 'revision' ? 'REV' : 'IDEA',
          warn: Boolean(n.isProtected && !unlockedNotes.has(n.id)),
          role: 'play',
          ref: n,
        });
      }
      for (const att of listMediaAttachments()) {
        items.push({
          id: `att:${att.noteId}:${att.id}`,
          kind: att.type === 'audio' ? 'audio' : 'image',
          format: att.mimeType.split('/')[1]?.toUpperCase() || att.type.toUpperCase(),
          source: 'PLOTAttachments',
          name: att.title,
          meta: `${att.noteTitle}${att.durationSeconds ? ` · ${att.durationSeconds}s` : ''}`,
          badge: att.type === 'audio' ? 'VOICE' : 'IMG',
          role: 'play',
          ref: att,
        });
      }
      return items;
    };

    const listAssets = () => {
      assertActive();
      return {
        work: { id: work.id, title: work.title, author: work.author, sourceKind: work.sourceKind },
        boards: work.boards.map((b) => ({ id: b.id, title: b.title, sequenceNumber: b.sequenceNumber, units: b.transcripts.length })),
        notes: work.notes.map((n) => ({ id: n.id, title: n.title, type: n.type, scope: n.scope })),
        themes: themeCatalog.map((t) => ({ id: t.id, label: t.label, mode: t.defaultTone })),
        attachments: listMediaAttachments().length,
      };
    };

    const exportAsset = async (assetId, format = 'json', opts = {}) => {
      assertActive();
      const id = String(assetId || '');
      const fmt = String(format || 'json').toLowerCase();
      const enc = (obj) => new TextEncoder().encode(`${JSON.stringify(obj, null, 2)}\n`);

      if (id === 'project' || id === 'snapshot' || id.startsWith('work:')) {
        const snapshotOut = {
          ...exportEditedSnapshot(work),
          exportedFrom: 'RDK.PG.PLOT',
          exportedAt: new Date().toISOString(),
        };
        return {
          mimeType: 'application/json',
          filename: `${work.id || 'plotbook'}.plotbook.json`,
          bytes: enc(snapshotOut),
        };
      }
      if (id.startsWith('board:')) {
        const board = getBoard(id.slice(6));
        if (!board) return null;
        if (fmt === 'md' || fmt === 'markdown') {
          const md = `# ${board.title}\n\n` + board.transcripts.map((u) => u.text).join('\n\n');
          return { mimeType: 'text/markdown', filename: `${board.id}.md`, bytes: new TextEncoder().encode(md) };
        }
        if (fmt === 'srt') {
          const lang = String(opts?.lang || '').trim();
          const srt = serializeTranscriptsToSrt(board.transcripts, { lang });
          return { mimeType: 'application/x-subrip', filename: `${board.id}${lang ? `.${lang}` : ''}.srt`, bytes: new TextEncoder().encode(srt) };
        }
        if (fmt === 'vtt' || fmt === 'webvtt') {
          const lang = String(opts?.lang || '').trim();
          const vtt = serializeTranscriptsToVtt(board.transcripts, { lang });
          return { mimeType: 'text/vtt', filename: `${board.id}${lang ? `.${lang}` : ''}.vtt`, bytes: new TextEncoder().encode(vtt) };
        }
        return {
          mimeType: 'application/json',
          filename: `${board.id}.plottranscript.json`,
          bytes: enc(serializeUniversalTranscriptDB(work, board, board.transcripts)),
        };
      }
      if (id.startsWith('note:')) {
        const note = work.notes.find((n) => n.id === id.slice(5));
        if (!note) return null;
        return { mimeType: 'application/json', filename: `${note.id}.plotnote.json`, bytes: enc(note) };
      }
      return null;
    };

    const totalTranscripts = work.boards.reduce((acc, b) => acc + b.transcripts.length, 0);

    return {
      parserId: plotsuiteUniversalParser.id,
      summary: {
        title: work.title,
        author: work.author,
        workId: work.id,
        sourceKind: work.sourceKind,
        boardCount: work.boards.length,
        transcriptCount: totalTranscripts,
        noteCount: work.notes.length,
        activeThemeId: work.activeThemeId,
        region: work.suiteOrigin || 'PLOTBook',
        entryCount: work.boards.length + work.notes.length,
      },
      capabilities: [
        'headless_resources',
        'unified_assets',
        'headless_export',
        'transcripts',
        'teleprompter',
        'reader',
        'notes',
        'themes',
        'gates',
        'commentary',
        'mermaid',
        'highlights',
        'plot_editor',
      ],
      getWork: () => work,
      listResources,
      readResource,
      listAssets,
      listUnifiedAssets,
      exportAsset,
      listBoards: () => {
        assertActive();
        return [...work.boards];
      },
      getBoard,
      listTranscripts: (boardId) => {
        const board = getBoard(boardId);
        return board ? [...board.transcripts] : [];
      },
      listNotes: ({ type = '', scope = '', unlockedOnly = false } = {}) => {
        assertActive();
        return work.notes.filter((n) => {
          if (type && n.type !== type) return false;
          if (scope && n.scope !== scope) return false;
          if (unlockedOnly && n.isProtected && !unlockedNotes.has(n.id)) return false;
          return true;
        });
      },
      listMediaAttachments,
      listThemes: () => {
        assertActive();
        return [...themeCatalog];
      },
      buildTeleprompterQueue: (boardId, defaultWpm = 140) => {
        const board = getBoard(boardId);
        if (!board) return [];
        return board.transcripts.map((unit) => {
          const wpm = unit.teleprompterSpeedWpm || defaultWpm;
          return {
            ...unit,
            effectiveWpm: wpm,
            durationMs: computeTeleprompterDurationMs(unit.text, wpm),
          };
        });
      },
      evaluateGate: (kind, targetId, attempt = '') => {
        assertActive();
        if (kind === 'board') {
          const board = getBoard(targetId);
          return evaluateBoardAccess(board, attempt, unlockedBoards);
        }
        if (kind === 'unit') {
          for (const b of work.boards) {
            const unit = b.transcripts.find((u) => u.id === targetId);
            if (unit) return evaluateSecretUnitAccess(unit, attempt, unlockedUnits);
          }
          return { unlocked: false, reason: 'missing-unit' };
        }
        if (kind === 'note') {
          const note = work.notes.find((n) => n.id === targetId);
          if (!note) return { unlocked: false, reason: 'missing-note' };
          if (!note.isProtected || unlockedNotes.has(note.id)) return { unlocked: true };
          if (attempt && String(attempt).trim() === String(note.pinCode || '').trim()) {
            return { unlocked: true };
          }
          return { unlocked: false, protected: true };
        }
        return { unlocked: false };
      },
      unlockGate: (kind, targetId, attempt = '') => {
        assertActive();
        if (kind === 'board') {
          const res = evaluateBoardAccess(getBoard(targetId), attempt, unlockedBoards);
          if (res.unlocked) unlockedBoards.add(targetId);
          return res;
        }
        if (kind === 'unit') {
          for (const b of work.boards) {
            const unit = b.transcripts.find((u) => u.id === targetId);
            if (unit) {
              const res = evaluateSecretUnitAccess(unit, attempt, unlockedUnits);
              if (res.unlocked) unlockedUnits.add(unit.id);
              return res;
            }
          }
        }
        if (kind === 'note') {
          const note = work.notes.find((n) => n.id === targetId);
          if (note && (!note.isProtected || String(attempt).trim() === String(note.pinCode || '').trim())) {
            unlockedNotes.add(note.id);
            return { unlocked: true };
          }
        }
        return { unlocked: false };
      },
      updateTranscriptUnit: (boardId, unitId, patch = {}) => {
        assertActive();
        const board = getBoard(boardId);
        if (!board) return null;
        const idx = board.transcripts.findIndex((u) => u.id === unitId);
        if (idx < 0) return null;
        const next = { ...board.transcripts[idx], ...patch, id: board.transcripts[idx].id };
        const markdownFeatures = extractMarkdownFeatures(next.text);
        next.inlineHighlights = markdownFeatures.highlights;
        next.mermaidBlocks = markdownFeatures.mermaidBlocks;
        board.transcripts[idx] = next;
        board.updatedAt = new Date().toISOString();
        return next;
      },
      exportTranscriptDB: (boardId) => {
        assertActive();
        const board = getBoard(boardId);
        if (!board) return null;
        return serializeUniversalTranscriptDB(work, board, board.transcripts);
      },
      exportSubtitles: (boardId, format = 'srt', opts = {}) => {
        assertActive();
        const board = getBoard(boardId);
        if (!board) return null;
        const fmt = String(format || 'srt').toLowerCase();
        if (fmt === 'vtt' || fmt === 'webvtt') {
          return serializeTranscriptsToVtt(board.transcripts, opts);
        }
        return serializeTranscriptsToSrt(board.transcripts, opts);
      },
      dispose: () => {
        disposed = true;
        unlockedBoards.clear();
        unlockedUnits.clear();
        unlockedNotes.clear();
      },
    };
  },
};

export default plotsuiteUniversalParser;
