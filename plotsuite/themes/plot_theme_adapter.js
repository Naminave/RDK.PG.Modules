/**
 * Safe CSS / theme token adapter between PLOTSuite (PlotThemeDefinition / Builtin Themes)
 * and RDK.PG's window.RDKThemeAPI ('rdk-pg-theme/v1').
 */

export const BUILTIN_PLOT_THEME_PRESETS = Object.freeze([
  {
    id: 'pastel-atelier',
    name: 'Pastel Atelier',
    subtitle: 'Cacao cálido con botones pastel y tinta marfil neutra',
    mode: 'dark',
    family: 'atelier',
    tokens: {
      bg: '#231C1D',
      bgDeep: '#1A1415',
      surface: '#2D2426',
      surfaceAlt: '#382D30',
      header: '#271F21',
      border: '#46393C',
      borderStrong: '#5E4D51',
      text: '#F2EFEA',
      ink: '#FAF8F4',
      textMuted: '#BEB5AE',
      accent: '#F5DF98',
      accentFg: '#1E1812',
      accentSoft: 'rgba(245, 223, 152, 0.14)',
      ring: 'rgba(245, 223, 152, 0.32)',
    },
  },
  {
    id: 'espresso-gold',
    name: 'Dorado Espresso',
    subtitle: 'Tostado espresso y dorado champán calibrado para lectura nocturna',
    mode: 'dark',
    family: 'atelier',
    tokens: {
      bg: '#1E1814',
      bgDeep: '#14100D',
      surface: '#28201B',
      surfaceAlt: '#332922',
      header: '#221B17',
      border: '#42362E',
      borderStrong: '#5B4B40',
      text: '#F3EFEA',
      ink: '#FBF8F3',
      textMuted: '#BFB3A8',
      accent: '#E2C57E',
      accentFg: '#1C160A',
      accentSoft: 'rgba(226, 197, 126, 0.14)',
      ring: 'rgba(226, 197, 126, 0.32)',
    },
  },
  {
    id: 'workspace-noir',
    name: 'Workspace Noir',
    subtitle: 'Obsidiana neutra de precisión con acento cobalto suave',
    mode: 'dark',
    family: 'editorial',
    tokens: {
      bg: '#09090B',
      bgDeep: '#050507',
      surface: '#111115',
      surfaceAlt: '#19191F',
      header: '#0D0D11',
      border: '#27272F',
      borderStrong: '#3B3B47',
      text: '#F4F4F5',
      ink: '#FAFAFA',
      textMuted: '#A1A1AA',
      accent: '#93C5FD',
      accentFg: '#0B1220',
      accentSoft: 'rgba(147, 197, 253, 0.14)',
      ring: 'rgba(147, 197, 253, 0.3)',
    },
  },
  {
    id: 'daylight-paper',
    name: 'Papel Editorial',
    subtitle: 'Papel marfil diurno con tinta carbón de lectura prolongada',
    mode: 'light',
    family: 'editorial',
    tokens: {
      bg: '#F7F5F0',
      bgDeep: '#EDE9E0',
      surface: '#FFFFFF',
      surfaceAlt: '#F1EDE4',
      header: '#F5F2EB',
      border: '#DFD9CC',
      borderStrong: '#C6BEAE',
      text: '#1F1E1B',
      ink: '#151411',
      textMuted: '#6E685C',
      accent: '#A16207',
      accentFg: '#FAF8F3',
      accentSoft: 'rgba(161, 98, 7, 0.12)',
      ring: 'rgba(161, 98, 7, 0.28)',
    },
  },
]);

const UNSAFE_CSS_VALUE_RE = /[;{}<>\\]|url\s*\(|expression\s*\(|@import/i;

function safeCss(val, fallback) {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 180 || UNSAFE_CSS_VALUE_RE.test(trimmed)) return fallback;
  return trimmed;
}

function sanitizeThemeId(raw) {
  const cleaned = String(raw || 'plot-custom')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefixed = cleaned.startsWith('plot-') ? cleaned : `plot-${cleaned || 'custom'}`;
  return prefixed.slice(0, 40);
}

/**
 * Converts a PlotThemeDefinition (or raw { id, name, mode, tokens } / snapshot.activeThemeId)
 * into an RDK.PG-compatible 'rdk-pg-theme/v1' metadata object (all tokens within ALLOWED_CSS_TOKENS).
 */
export function plotThemeToRdkTheme(input, fallbackMode = 'dark') {
  if (!input) return null;
  if (typeof input === 'string') {
    const preset = BUILTIN_PLOT_THEME_PRESETS.find((p) => p.id === input || `plot-${p.id}` === input);
    return preset ? plotThemeToRdkTheme(preset) : null;
  }
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.schema === 'rdk-pg-theme/v1' && input.tokens) return input;

  const t = input.tokens && typeof input.tokens === 'object' ? input.tokens : input;
  const mode = input.mode === 'light' || fallbackMode === 'light' ? 'light' : 'dark';
  const id = sanitizeThemeId(input.id || input.name || 'plot-theme');
  const label = String(input.name || input.label || input.id || 'PLOT Theme').trim().slice(0, 64);

  const bgApp = safeCss(t.bg, mode === 'light' ? '#F7F5F0' : '#1E1814');
  const bgDeep = safeCss(t.bgDeep, mode === 'light' ? '#EDE9E0' : '#14100D');
  const surface = safeCss(t.surface, mode === 'light' ? '#FFFFFF' : '#28201B');
  const surfaceAlt = safeCss(t.surfaceAlt, mode === 'light' ? '#F1EDE4' : '#332922');
  const border = safeCss(t.border, mode === 'light' ? '#DFD9CC' : '#42362E');
  const borderStrong = safeCss(t.borderStrong, mode === 'light' ? '#C6BEAE' : '#5B4B40');
  const text = safeCss(t.text, mode === 'light' ? '#1F1E1B' : '#F3EFEA');
  const ink = safeCss(t.ink, text);
  const textMuted = safeCss(t.textMuted, mode === 'light' ? '#6E685C' : '#BFB3A8');
  const accent = safeCss(t.accent, mode === 'light' ? '#A16207' : '#E2C57E');
  const accentFg = safeCss(t.accentFg, mode === 'light' ? '#FAF8F3' : '#1C160A');
  const accentSoft = safeCss(t.accentSoft, 'rgba(226, 197, 126, 0.14)');
  const ring = safeCss(t.ring, 'rgba(226, 197, 126, 0.32)');

  const mapped = {
    '--bg-app': bgApp,
    '--bg-panel': surface,
    '--bg-elev': surfaceAlt,
    '--bg-hover': surfaceAlt,
    '--bg-input': bgDeep,
    '--border': border,
    '--border-strong': borderStrong,
    '--hud-border': borderStrong,
    '--text': ink,
    '--text-dim': text,
    '--text-muted': textMuted,
    '--glass-bg': surface,
    '--glass-bg-strong': bgDeep,
    '--glass-bg-soft': surfaceAlt,
    '--checker-a': bgDeep,
    '--checker-b': surface,
    '--accent': accent,
    '--accent-bright': accent,
    '--accent-dim': accentSoft,
    '--accent-active-fg': accentFg,
    '--accent-ink': accent,
    '--accent-border': borderStrong,
    '--focus-ring': ring,
    '--wave-c1': accent,
    '--wave-c2': safeCss(t.revisionBg, borderStrong),
    '--wave-c3': safeCss(t.ideaBg, textMuted),
  };

  const hexBg = /^#[0-9a-f]{6}$/i.test(bgApp) ? bgApp : (mode === 'light' ? '#F7F5F0' : '#1E1814');
  return {
    schema: 'rdk-pg-theme/v1',
    id,
    label,
    author: String(input.author || input.inspiration || 'PLOTSuite').trim().slice(0, 64),
    version: String(input.version || '1.0.0').trim().slice(0, 24),
    defaultTone: mode,
    metaColors: mode === 'light'
      ? { dark: '#18181b', dim: '#27272a', 'soft-light': hexBg, light: hexBg }
      : { dark: hexBg, dim: hexBg, 'soft-light': '#ece8df', light: '#f7f5f0' },
    tokens: mode === 'light'
      ? { light: mapped }
      : { dark: mapped },
  };
}
