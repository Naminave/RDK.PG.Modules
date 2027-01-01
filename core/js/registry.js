/**
 * RDK PlayGround Parser Registry & declarative config validator.
 * Zero eval() — validates plain JSON data for supported config version 3.
 */

const _parsers = new Map();
const SHA256_RE = /^[a-f0-9]{64}$/i;
const HTTPS_URL_RE = /^https:\/\//i;
const VALID_PLATFORMS = new Set(['psx', 'mips', 'generic', 'plotsuite']);
const DISC_PLATFORMS = new Set(['psx', 'mips']);
const VALID_BG_MODES = new Set(['opaque', 'translucent', 'transparent']);
const VALID_RENDERERS = new Set(['webgl2', 'webgpu', 'auto']);
const VALID_UI_MODES = new Set(['full', 'minimal', 'none']);
const SUPPORTED_CONFIG_VERSIONS = new Set([3]);

export function registerParser(parserDef) {
  if (!parserDef || typeof parserDef.id !== 'string' || !parserDef.id) {
    throw new Error('Parser module must export a non-empty string id.');
  }
  for (const fnName of ['canMount', 'mount']) {
    if (typeof parserDef[fnName] !== 'function') {
      throw new Error(`Parser "${parserDef.id}" is missing required method: ${fnName}()`);
    }
  }
  _parsers.set(parserDef.id, parserDef);
  return parserDef;
}

export function getParser(id) {
  return _parsers.get(id) || null;
}

export function listParsers() {
  return [..._parsers.values()];
}

function normalizeEngine(engine) {
  if (typeof engine === 'string' && engine.trim()) {
    return { id: engine.trim(), name: engine.trim(), vendor: '', version: '', kind: '' };
  }
  if (engine && typeof engine === 'object' && !Array.isArray(engine) && typeof engine.id === 'string' && engine.id.trim()) {
    return {
      id: engine.id.trim(),
      name: typeof engine.name === 'string' && engine.name.trim() ? engine.name.trim() : engine.id.trim(),
      vendor: typeof engine.vendor === 'string' ? engine.vendor.trim() : '',
      version: typeof engine.version === 'string' ? engine.version.trim() : '',
      kind: typeof engine.kind === 'string' ? engine.kind.trim() : '',
    };
  }
  return null;
}

export function extractConfigMetadata(cfg = {}) {
  return {
    schema_version: Number.isInteger(cfg.schema_version) ? cfg.schema_version : 3,
    experimental: cfg.experimental === true,
    description: typeof cfg.description === 'string' ? cfg.description.trim() : '',
    developer: typeof cfg.developer === 'string' ? cfg.developer.trim() : '',
    publisher: typeof cfg.publisher === 'string' ? cfg.publisher.trim() : '',
    engine: normalizeEngine(cfg.engine),
    middleware: Array.isArray(cfg.middleware) ? cfg.middleware.map((m) => String(m || '').trim()).filter(Boolean) : [],
    author: typeof cfg.author === 'string' ? cfg.author.trim() : '',
    version: typeof cfg.version === 'string' ? cfg.version.trim() : '',
    tags: Array.isArray(cfg.tags) ? cfg.tags.map((t) => String(t || '').trim()).filter(Boolean) : [],
    cover_url: typeof cfg.cover_url === 'string' && HTTPS_URL_RE.test(cfg.cover_url) ? cfg.cover_url : '',
    backdrop_url: typeof cfg.backdrop_url === 'string' && HTTPS_URL_RE.test(cfg.backdrop_url) ? cfg.backdrop_url : '',
    icon_url: typeof cfg.icon_url === 'string' && HTTPS_URL_RE.test(cfg.icon_url) ? cfg.icon_url : '',
    integrity: cfg.integrity && typeof cfg.integrity === 'object' && !Array.isArray(cfg.integrity) ? cfg.integrity : null,
    embed_defaults: cfg.embed_defaults && typeof cfg.embed_defaults === 'object' && !Array.isArray(cfg.embed_defaults) ? cfg.embed_defaults : null,
    sources: Array.isArray(cfg.sources) ? cfg.sources : [],
    editions: cfg.editions && typeof cfg.editions === 'object' && !Array.isArray(cfg.editions) ? cfg.editions : null,
    plotsuite: cfg.plotsuite && typeof cfg.plotsuite === 'object' && !Array.isArray(cfg.plotsuite) ? cfg.plotsuite : null,
    cli: cfg.cli && typeof cfg.cli === 'object' && !Array.isArray(cfg.cli) ? cfg.cli : null,
    play_plot_role: cfg.play_plot_role && typeof cfg.play_plot_role === 'object' && !Array.isArray(cfg.play_plot_role) ? cfg.play_plot_role : null,
  };
}

export function validateGameConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return { ok: false, errors: ['Config must be a JSON object.'] };
  }
  if (cfg.schema !== 'rdk-playground-config/v3') {
    errors.push(`Unsupported schema "${cfg.schema}" (expected "rdk-playground-config/v3").`);
  }
  if (!Number.isInteger(cfg.schema_version) || !SUPPORTED_CONFIG_VERSIONS.has(cfg.schema_version)) {
    errors.push('schema_version must be 3 (v1 and v2 were retired).');
  }
  for (const key of ['game_id', 'title', 'platform', 'parser_id']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) {
      errors.push(`Missing or invalid string field: ${key}`);
    }
  }
  if (cfg.experimental !== undefined && typeof cfg.experimental !== 'boolean') {
    errors.push('experimental must be a boolean.');
  }
  if (typeof cfg.platform === 'string' && cfg.platform.trim() && !VALID_PLATFORMS.has(cfg.platform)) {
    errors.push(`platform must be one of: ${[...VALID_PLATFORMS].join(', ')}.`);
  }
  if (cfg.compatibility !== undefined) {
    if (!cfg.compatibility || typeof cfg.compatibility !== 'object' || Array.isArray(cfg.compatibility)) {
      errors.push('compatibility must be an object.');
    } else {
      for (const key of ['parser_api_version', 'playground_api_version']) {
        const minimum = key === 'playground_api_version' ? 2 : 1;
        if (!Number.isInteger(cfg.compatibility[key]) || cfg.compatibility[key] < minimum) {
          errors.push(`compatibility.${key} must be an integer >= ${minimum}.`);
        }
      }
    }
  }
  const requiresDiscRegions = DISC_PLATFORMS.has(cfg.platform);
  if (requiresDiscRegions && (!cfg.regions || typeof cfg.regions !== 'object' || Array.isArray(cfg.regions) || Object.keys(cfg.regions).length === 0)) {
    errors.push('regions must be a non-empty object.');
  } else if (cfg.regions !== undefined) {
    if (!cfg.regions || typeof cfg.regions !== 'object' || Array.isArray(cfg.regions) || Object.keys(cfg.regions).length === 0) {
      errors.push('regions must be a non-empty object when declared.');
    } else {
      for (const [regionName, region] of Object.entries(cfg.regions)) {
        if (!region || typeof region !== 'object' || Array.isArray(region)) {
          errors.push(`regions.${regionName} must be an object.`);
          continue;
        }
        if (requiresDiscRegions && (typeof region.exe !== 'string' || !region.exe.trim())) {
          errors.push(`regions.${regionName}.exe must be a non-empty string.`);
        }
        if (region.resource_lba !== undefined && (!Number.isInteger(region.resource_lba) || region.resource_lba < 0)) {
          errors.push(`regions.${regionName}.resource_lba must be a non-negative integer.`);
        }
        if (region.resource_entries !== undefined && (!Number.isInteger(region.resource_entries) || region.resource_entries < 1)) {
          errors.push(`regions.${regionName}.resource_entries must be a positive integer.`);
        }
        if (region.overlay_load_vma !== undefined && (typeof region.overlay_load_vma !== 'string' || !/^0x[0-9a-f]+$/i.test(region.overlay_load_vma))) {
          errors.push(`regions.${regionName}.overlay_load_vma must be a hexadecimal address string.`);
        }
      }
    }
  }
  if (cfg.builds !== undefined) {
    if (!cfg.builds || typeof cfg.builds !== 'object' || Array.isArray(cfg.builds) || Object.keys(cfg.builds).length === 0) {
      errors.push('builds must be a non-empty object when declared.');
    } else {
      for (const [buildId, build] of Object.entries(cfg.builds)) {
        const prefix = `builds.${buildId}`;
        if (!build || typeof build !== 'object' || Array.isArray(build)) {
          errors.push(`${prefix} must be an object.`);
          continue;
        }
        if (typeof build.build_type !== 'string' || !build.build_type.trim()) {
          errors.push(`${prefix}.build_type must be a non-empty string.`);
        }
        const identity = build.identity;
        if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
          errors.push(`${prefix}.identity must be an object.`);
        } else {
          for (const key of ['exe', 'volume_id']) {
            if (typeof identity[key] !== 'string' || !identity[key].trim()) {
              errors.push(`${prefix}.identity.${key} must be a non-empty string.`);
            }
          }
          if (identity.resource_lba !== undefined && (!Number.isInteger(identity.resource_lba) || identity.resource_lba < 0)) {
            errors.push(`${prefix}.identity.resource_lba must be a non-negative integer.`);
          }
          if (identity.resource_entries !== undefined && (!Number.isInteger(identity.resource_entries) || identity.resource_entries < 1)) {
            errors.push(`${prefix}.identity.resource_entries must be a positive integer.`);
          }
        }
        if (build.overlay_load_vma !== undefined && (typeof build.overlay_load_vma !== 'string' || !/^0x[0-9a-f]+$/i.test(build.overlay_load_vma))) {
          errors.push(`${prefix}.overlay_load_vma must be a hexadecimal address string.`);
        }
        if (build.overlay_load_vma_source !== undefined &&
            (typeof build.overlay_load_vma_source !== 'string' || !build.overlay_load_vma_source.trim())) {
          errors.push(`${prefix}.overlay_load_vma_source must be a non-empty string.`);
        }
      }
    }
  }
  if (!requiresDiscRegions && cfg.regions === undefined && cfg.editions === undefined && (!Array.isArray(cfg.sources) || !cfg.sources.length)) {
    errors.push('Non-disc configs must declare regions, editions, or a non-empty sources array.');
  }
  if (cfg.editions !== undefined) {
    if (!cfg.editions || typeof cfg.editions !== 'object' || Array.isArray(cfg.editions) || Object.keys(cfg.editions).length === 0) {
      errors.push('editions must be a non-empty object when declared.');
    }
  }
  if (cfg.plotsuite !== undefined && (!cfg.plotsuite || typeof cfg.plotsuite !== 'object' || Array.isArray(cfg.plotsuite))) {
    errors.push('plotsuite must be an object.');
  }
  if (cfg.cli !== undefined && (!cfg.cli || typeof cfg.cli !== 'object' || Array.isArray(cfg.cli))) {
    errors.push('cli must be an object.');
  }
  for (const key of ['description', 'developer', 'publisher', 'author', 'version']) {
    if (cfg[key] !== undefined && typeof cfg[key] !== 'string') {
      errors.push(`Optional field "${key}" must be a string.`);
    }
  }
  if (cfg.engine !== undefined) {
    if (typeof cfg.engine === 'string') {
      if (!cfg.engine.trim()) errors.push('engine must be a non-empty string or object with non-empty id.');
    } else if (!cfg.engine || typeof cfg.engine !== 'object' || Array.isArray(cfg.engine)) {
      errors.push('engine must be a non-empty string or object.');
    } else {
      if (typeof cfg.engine.id !== 'string' || !cfg.engine.id.trim()) {
        errors.push('engine.id must be a non-empty string.');
      }
      for (const eKey of ['name', 'vendor', 'version', 'kind']) {
        if (cfg.engine[eKey] !== undefined && (typeof cfg.engine[eKey] !== 'string' || !cfg.engine[eKey].trim())) {
          errors.push(`engine.${eKey} must be a non-empty string.`);
        }
      }
    }
  }
  if (cfg.middleware !== undefined && (!Array.isArray(cfg.middleware) || cfg.middleware.some((m) => typeof m !== 'string' || !m.trim()))) {
    errors.push('middleware must be an array of non-empty strings.');
  }
  if (cfg.tags !== undefined && (!Array.isArray(cfg.tags) || cfg.tags.some((t) => typeof t !== 'string' || !t.trim()))) {
    errors.push('tags must be an array of non-empty strings.');
  }
  for (const key of ['cover_url', 'backdrop_url', 'icon_url']) {
    if (cfg[key] !== undefined && (typeof cfg[key] !== 'string' || !HTTPS_URL_RE.test(cfg[key]))) {
      errors.push(`Optional URL field "${key}" must use https://.`);
    }
  }
  if (cfg.integrity !== undefined) {
    if (!cfg.integrity || typeof cfg.integrity !== 'object' || Array.isArray(cfg.integrity)) {
      errors.push('integrity must be an object.');
    } else {
      if (cfg.integrity.algorithm !== undefined && cfg.integrity.algorithm !== 'sha256') {
        errors.push('integrity.algorithm must be "sha256".');
      }
      for (const hKey of ['config_sha256', 'parser_sha256']) {
        if (cfg.integrity[hKey] !== undefined && (typeof cfg.integrity[hKey] !== 'string' || !SHA256_RE.test(cfg.integrity[hKey]))) {
          errors.push(`integrity.${hKey} must be a 64-character hex SHA-256 string.`);
        }
      }
    }
  }
  if (cfg.embed_defaults !== undefined) {
    const ed = cfg.embed_defaults;
    if (!ed || typeof ed !== 'object' || Array.isArray(ed)) {
      errors.push('embed_defaults must be an object.');
    } else {
      if (ed.backgroundMode !== undefined && !VALID_BG_MODES.has(ed.backgroundMode)) {
        errors.push(`embed_defaults.backgroundMode must be one of: ${[...VALID_BG_MODES].join(', ')}.`);
      }
      if (ed.renderer !== undefined && !VALID_RENDERERS.has(ed.renderer)) {
        errors.push(`embed_defaults.renderer must be one of: ${[...VALID_RENDERERS].join(', ')}.`);
      }
      if (ed.ui !== undefined && !VALID_UI_MODES.has(ed.ui)) {
        errors.push(`embed_defaults.ui must be one of: ${[...VALID_UI_MODES].join(', ')}.`);
      }
      if (ed.pip !== undefined && typeof ed.pip !== 'boolean') {
        errors.push('embed_defaults.pip must be a boolean.');
      }
      if (ed.autorotate !== undefined && typeof ed.autorotate !== 'boolean') {
        errors.push('embed_defaults.autorotate must be a boolean.');
      }
    }
  }
  if (cfg.sources !== undefined) {
    if (!Array.isArray(cfg.sources)) {
      errors.push('sources must be an array.');
    } else {
      for (const [i, src] of cfg.sources.entries()) {
        if (!src || typeof src !== 'object' || typeof src.id !== 'string' || !src.id.trim() || typeof src.label !== 'string' || !src.label.trim()) {
          errors.push(`sources[${i}] must be an object with non-empty string id and label.`);
        }
      }
    }
  }
  if (cfg.ui_and_video?.embedded_tims !== undefined) {
    if (!Array.isArray(cfg.ui_and_video.embedded_tims)) {
      errors.push('ui_and_video.embedded_tims must be an array.');
    } else {
      for (const [i, item] of cfg.ui_and_video.embedded_tims.entries()) {
        if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path.trim()) {
          errors.push(`ui_and_video.embedded_tims[${i}].path must be a non-empty string.`);
        }
        const validOff = (Number.isInteger(item?.offset) && item.offset >= 0)
          || (typeof item?.offset === 'string' && /^0x[0-9a-f]+$/i.test(item.offset));
        if (!validOff) {
          errors.push(`ui_and_video.embedded_tims[${i}].offset must be a non-negative integer or hex string.`);
        }
        if (item?.signature_hex !== undefined && (typeof item.signature_hex !== 'string' || !/^[0-9a-f]+$/i.test(item.signature_hex) || item.signature_hex.length % 2 !== 0)) {
          errors.push(`ui_and_video.embedded_tims[${i}].signature_hex must be an even-length hex string.`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
