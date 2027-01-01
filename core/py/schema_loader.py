"""Python loader & validator for RDK PlayGround declarative configs (V3).

Reads the exact same `config.json` files consumed by the browser `RDK.PG` ES modules
so Python tools and JS viewers never diverge on offsets, strides, UV permutations, or VRAM origins.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

SUPPORTED_SCHEMA = "rdk-playground-config/v3"
SUPPORTED_SCHEMA_VERSIONS = {3}
VALID_PLATFORMS = {"psx", "mips", "generic", "plotsuite"}
DISC_PLATFORMS = {"psx", "mips"}
REQUIRED_STR_FIELDS = ("game_id", "title", "platform", "parser_id")
OPTIONAL_STR_FIELDS = ("description", "developer", "publisher", "author", "version")
OPTIONAL_HTTPS_FIELDS = ("cover_url", "backdrop_url", "icon_url")
SHA256_RE = re.compile(r"^[a-fA-F0-9]{64}$")
VALID_BG_MODES = {"opaque", "translucent", "transparent"}
VALID_RENDERERS = {"webgl2", "webgpu", "auto"}
VALID_UI_MODES = {"full", "minimal", "none"}


def validate_game_config(cfg: Any) -> list[str]:
    errors: list[str] = []
    if not isinstance(cfg, dict):
        return ["Config root must be a JSON object."]
    if cfg.get("schema") != SUPPORTED_SCHEMA:
        errors.append(f"Unsupported schema {cfg.get('schema')!r} (expected {SUPPORTED_SCHEMA!r}).")
    sv = cfg.get("schema_version")
    if not isinstance(sv, int) or isinstance(sv, bool) or sv not in SUPPORTED_SCHEMA_VERSIONS:
        errors.append("schema_version must be 3 (v1 and v2 were retired).")
    if "experimental" in cfg and not isinstance(cfg["experimental"], bool):
        errors.append("experimental must be a boolean.")
    for key in REQUIRED_STR_FIELDS:
        val = cfg.get(key)
        if not isinstance(val, str) or not val.strip():
            errors.append(f"Missing or invalid string field: {key}")
    platform = cfg.get("platform")
    if isinstance(platform, str) and platform.strip() and platform not in VALID_PLATFORMS:
        errors.append(f"platform must be one of {sorted(VALID_PLATFORMS)}.")
    if "compatibility" in cfg:
        compatibility = cfg["compatibility"]
        if not isinstance(compatibility, dict):
            errors.append("compatibility must be an object.")
        else:
            for key in ("parser_api_version", "playground_api_version"):
                version = compatibility.get(key)
                minimum = 2 if key == "playground_api_version" else 1
                if not isinstance(version, int) or isinstance(version, bool) or version < minimum:
                    errors.append(f"compatibility.{key} must be an integer >= {minimum}.")

    requires_disc_regions = platform in DISC_PLATFORMS
    regions = cfg.get("regions")
    if requires_disc_regions and (not isinstance(regions, dict) or not regions):
        errors.append("regions must be a non-empty object.")
    elif "regions" in cfg:
        if not isinstance(regions, dict) or not regions:
            errors.append("regions must be a non-empty object when declared.")
        else:
            for region_name, region in regions.items():
                if not isinstance(region, dict):
                    errors.append(f"regions.{region_name} must be an object.")
                    continue
                exe = region.get("exe")
                if requires_disc_regions and (not isinstance(exe, str) or not exe.strip()):
                    errors.append(f"regions.{region_name}.exe must be a non-empty string.")
                resource_lba = region.get("resource_lba")
                if resource_lba is not None and (
                    not isinstance(resource_lba, int) or isinstance(resource_lba, bool) or resource_lba < 0
                ):
                    errors.append(f"regions.{region_name}.resource_lba must be a non-negative integer.")
                resource_entries = region.get("resource_entries")
                if resource_entries is not None and (
                    not isinstance(resource_entries, int) or isinstance(resource_entries, bool) or resource_entries < 1
                ):
                    errors.append(f"regions.{region_name}.resource_entries must be a positive integer.")
                overlay_load_vma = region.get("overlay_load_vma")
                if overlay_load_vma is not None and (
                    not isinstance(overlay_load_vma, str) or not re.fullmatch(r"0x[0-9a-f]+", overlay_load_vma, re.IGNORECASE)
                ):
                    errors.append(f"regions.{region_name}.overlay_load_vma must be a hexadecimal address string.")

    if "builds" in cfg:
        builds = cfg["builds"]
        if not isinstance(builds, dict) or not builds:
            errors.append("builds must be a non-empty object when declared.")
        else:
            for build_id, build in builds.items():
                prefix = f"builds.{build_id}"
                if not isinstance(build, dict):
                    errors.append(f"{prefix} must be an object.")
                    continue
                build_type = build.get("build_type")
                if not isinstance(build_type, str) or not build_type.strip():
                    errors.append(f"{prefix}.build_type must be a non-empty string.")
                overlay_load_vma = build.get("overlay_load_vma")
                if overlay_load_vma is not None and (
                    not isinstance(overlay_load_vma, str)
                    or not re.fullmatch(r"0x[0-9a-f]+", overlay_load_vma, re.IGNORECASE)
                ):
                    errors.append(f"{prefix}.overlay_load_vma must be a hexadecimal address string.")
                overlay_load_vma_source = build.get("overlay_load_vma_source")
                if overlay_load_vma_source is not None and (
                    not isinstance(overlay_load_vma_source, str) or not overlay_load_vma_source.strip()
                ):
                    errors.append(f"{prefix}.overlay_load_vma_source must be a non-empty string.")
                identity = build.get("identity")
                if not isinstance(identity, dict):
                    errors.append(f"{prefix}.identity must be an object.")
                else:
                    for key in ("exe", "volume_id"):
                        if not isinstance(identity.get(key), str) or not identity[key].strip():
                            errors.append(f"{prefix}.identity.{key} must be a non-empty string.")
                    for key, minimum in (("resource_lba", 0), ("resource_entries", 1)):
                        value = identity.get(key)
                        if value is not None and (
                            not isinstance(value, int) or isinstance(value, bool) or value < minimum
                        ):
                            errors.append(f"{prefix}.identity.{key} must be an integer >= {minimum}.")
                models = build.get("models")
                if models is not None:
                    if not isinstance(models, dict):
                        errors.append(f"{prefix}.models must be an object.")
                    elif "m3d_files" in models:
                        m3d_files = models["m3d_files"]
                        if not isinstance(m3d_files, list):
                            errors.append(f"{prefix}.models.m3d_files must be an array.")
                        else:
                            for index, model in enumerate(m3d_files):
                                model_prefix = f"{prefix}.models.m3d_files[{index}]"
                                if not isinstance(model, dict) or not isinstance(model.get("path"), str) or not model["path"].strip():
                                    errors.append(f"{model_prefix}.path must be a non-empty string.")
                                    continue
                                actor_info = model.get("actor_info")
                                if actor_info is not None and not isinstance(actor_info, dict):
                                    errors.append(f"{model_prefix}.actor_info must be an object.")

    if not requires_disc_regions and "regions" not in cfg and "editions" not in cfg and not cfg.get("sources"):
        errors.append("Non-disc configs must declare regions, editions, or a non-empty sources array.")

    if "editions" in cfg:
        editions = cfg["editions"]
        if not isinstance(editions, dict) or not editions:
            errors.append("editions must be a non-empty object when declared.")
    if "plotsuite" in cfg and not isinstance(cfg["plotsuite"], dict):
        errors.append("plotsuite must be an object.")
    if "cli" in cfg and not isinstance(cfg["cli"], dict):
        errors.append("cli must be an object.")

    for key in OPTIONAL_STR_FIELDS:
        if key in cfg and not isinstance(cfg[key], str):
            errors.append(f"Optional field '{key}' must be a string.")
    if "engine" in cfg:
        engine = cfg["engine"]
        if isinstance(engine, str):
            if not engine.strip():
                errors.append("engine must be a non-empty string or object with non-empty id.")
        elif not isinstance(engine, dict):
            errors.append("engine must be a non-empty string or object.")
        else:
            if not isinstance(engine.get("id"), str) or not engine["id"].strip():
                errors.append("engine.id must be a non-empty string.")
            for ekey in ("name", "vendor", "version", "kind"):
                if ekey in engine and (not isinstance(engine[ekey], str) or not engine[ekey].strip()):
                    errors.append(f"engine.{ekey} must be a non-empty string.")
    if "middleware" in cfg:
        mw = cfg["middleware"]
        if not isinstance(mw, list) or any(not isinstance(m, str) or not m.strip() for m in mw):
            errors.append("middleware must be an array of non-empty strings.")
    if "tags" in cfg:
        tags = cfg["tags"]
        if not isinstance(tags, list) or any(not isinstance(t, str) or not t.strip() for t in tags):
            errors.append("tags must be an array of non-empty strings.")
    for key in OPTIONAL_HTTPS_FIELDS:
        if key in cfg:
            val = cfg[key]
            if not isinstance(val, str) or not val.lower().startswith("https://"):
                errors.append(f"Optional URL field '{key}' must use https://.")
    if "integrity" in cfg:
        integ = cfg["integrity"]
        if not isinstance(integ, dict):
            errors.append("integrity must be an object.")
        else:
            if "algorithm" in integ and integ["algorithm"] != "sha256":
                errors.append("integrity.algorithm must be 'sha256'.")
            for hkey in ("config_sha256", "parser_sha256"):
                if hkey in integ and (not isinstance(integ[hkey], str) or not SHA256_RE.match(integ[hkey])):
                    errors.append(f"integrity.{hkey} must be a 64-character hex SHA-256 string.")
    if "embed_defaults" in cfg:
        ed = cfg["embed_defaults"]
        if not isinstance(ed, dict):
            errors.append("embed_defaults must be an object.")
        else:
            if "backgroundMode" in ed and ed["backgroundMode"] not in VALID_BG_MODES:
                errors.append(f"embed_defaults.backgroundMode must be one of {sorted(VALID_BG_MODES)}.")
            if "renderer" in ed and ed["renderer"] not in VALID_RENDERERS:
                errors.append(f"embed_defaults.renderer must be one of {sorted(VALID_RENDERERS)}.")
            if "ui" in ed and ed["ui"] not in VALID_UI_MODES:
                errors.append(f"embed_defaults.ui must be one of {sorted(VALID_UI_MODES)}.")
            for bkey in ("pip", "autorotate"):
                if bkey in ed and not isinstance(ed[bkey], bool):
                    errors.append(f"embed_defaults.{bkey} must be a boolean.")
    if "sources" in cfg:
        srcs = cfg["sources"]
        if not isinstance(srcs, list):
            errors.append("sources must be an array.")
        else:
            for i, src in enumerate(srcs):
                if (
                    not isinstance(src, dict)
                    or not isinstance(src.get("id"), str)
                    or not src["id"].strip()
                    or not isinstance(src.get("label"), str)
                    or not src["label"].strip()
                ):
                    errors.append(f"sources[{i}] must be an object with non-empty string id and label.")
    uiv = cfg.get("ui_and_video")
    if isinstance(uiv, dict) and "embedded_tims" in uiv:
        emb = uiv["embedded_tims"]
        if not isinstance(emb, list):
            errors.append("ui_and_video.embedded_tims must be an array.")
        else:
            for i, item in enumerate(emb):
                if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"].strip():
                    errors.append(f"ui_and_video.embedded_tims[{i}].path must be a non-empty string.")
                off = item.get("offset") if isinstance(item, dict) else None
                valid_off = (isinstance(off, int) and not isinstance(off, bool) and off >= 0) or (
                    isinstance(off, str) and bool(re.fullmatch(r"0x[0-9a-f]+", off, re.IGNORECASE))
                )
                if not valid_off:
                    errors.append(f"ui_and_video.embedded_tims[{i}].offset must be a non-negative integer or hex string.")
                sig = item.get("signature_hex") if isinstance(item, dict) else None
                if sig is not None and (
                    not isinstance(sig, str) or not re.fullmatch(r"[0-9a-f]+", sig, re.IGNORECASE) or len(sig) % 2 != 0
                ):
                    errors.append(f"ui_and_video.embedded_tims[{i}].signature_hex must be an even-length hex string.")
    return errors


def load_game_config(path: str | Path) -> dict[str, Any]:
    cfg_path = Path(path)
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    errors = validate_game_config(cfg)
    if errors:
        raise ValueError(f"Invalid PlayGround config {cfg_path}: {'; '.join(errors)}")
    return cfg


def parse_hex_or_int(val: Any, default: int = 0) -> int:
    if isinstance(val, bool):
        return default
    if isinstance(val, int):
        return val
    if isinstance(val, str):
        s = val.strip()
        try:
            return int(s, 16) if s.lower().startswith("0x") else int(s, 10)
        except ValueError:
            return default
    return default


def resolve_config_by_game_id(game_id: str, configs_root: str | Path | None = None, platform: str = "psx") -> dict[str, Any]:
    if configs_root is None:
        modules_root = Path(__file__).resolve().parents[2]
        configs_root = modules_root.parent / "RDK.PG.Configs" / platform
    cfg_path = Path(configs_root) / game_id / "config.json"
    return load_game_config(cfg_path)
