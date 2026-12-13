from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import time
import zipfile
from pathlib import Path

PLATFORM_SPECIFIC_RESOURCES = {"python", "jre"}

PACK_PRESETS: dict[str, list[str]] = {
    "full": [
        "python",
        "udpipe_model",
        "stanza_model",
        "udpipe_model_zh",
        "stanza_model_zh",
        "jre",
        "stanford_parser",
        "stanford_tregex",
    ],
    "core": ["python", "udpipe_model", "stanza_model"],
    "zh": ["udpipe_model_zh", "stanza_model_zh"],
    "neosca": ["jre", "stanford_parser", "stanford_tregex"],
}

RESOURCE_PATHS: dict[str, list[str]] = {
    "python": ["runtime", "venv"],
    "udpipe_model": ["models/english-ewt-ud-2.4-190531.udpipe"],
    "udpipe_model_zh": ["models/chinese-gsd-ud-2.4-190531.udpipe"],
    "stanza_model": ["stanza_resources/en", "stanza_resources/resources.json"],
    "stanza_model_zh": ["stanza_resources/zh-hans", "stanza_resources/resources.json"],
    "jre": ["java"],
    "stanford_parser": ["stanford/parser"],
    "stanford_tregex": ["stanford/tregex"],
}


def current_platform_key() -> str:
    system = platform.system().lower()
    machine = platform.machine().lower()
    is_64 = "64" in machine or machine in ("aarch64", "arm64")
    if system == "windows":
        return "windows-x64" if is_64 else "windows-x86"
    if system == "darwin":
        return "macos-arm64" if machine in ("aarch64", "arm64") else "macos-x64"
    return "linux-x64" if is_64 else "linux-x86"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def should_skip_file(rel_parts: tuple[str, ...]) -> bool:
    for part in rel_parts:
        if part in ("__pycache__", ".pytest_cache"):
            return True
    if rel_parts and rel_parts[-1].endswith((".pyc", ".pyo")):
        return True
    return False


def add_path_to_zip(zf: zipfile.ZipFile, src: Path, arc_prefix: str, added: set[str]) -> int:
    count = 0
    if src.is_file():
        arcname = arc_prefix.replace("\\", "/")
        if arcname not in added:
            zf.write(src, arcname)
            added.add(arcname)
            count += 1
        return count
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in ("__pycache__", ".pytest_cache")]
        root_path = Path(root)
        for name in files:
            file_path = root_path / name
            rel = file_path.relative_to(src)
            if should_skip_file(rel.parts):
                continue
            arcname = f"{arc_prefix}/{rel.as_posix()}".replace("\\", "/")
            if arcname not in added:
                zf.write(file_path, arcname)
                added.add(arcname)
                count += 1
    return count


def build_bundle(
    data_dir: Path,
    out_dir: Path,
    pack_name: str,
    resources: list[str],
    platform_key: str,
) -> Path:
    present_resources: list[str] = []
    missing_resources: list[str] = []
    for rid in resources:
        rel_targets = RESOURCE_PATHS.get(rid)
        if not rel_targets:
            raise ValueError(f"Unknown resource id: {rid}")
        primary = data_dir / rel_targets[0]
        if primary.exists():
            present_resources.append(rid)
        else:
            missing_resources.append(rid)

    if not present_resources:
        raise FileNotFoundError(
            f"None of the resources for pack '{pack_name}' exist under {data_dir}: {missing_resources}"
        )
    if missing_resources:
        print(f"[pack] Warning: skipping missing resources in {data_dir}: {', '.join(missing_resources)}")

    is_platform_specific = any(rid in PLATFORM_SPECIFIC_RESOURCES for rid in present_resources)
    bundle_platform = platform_key if is_platform_specific else "all"
    suffix = f"-{bundle_platform}" if is_platform_specific else ""
    out_dir.mkdir(parents=True, exist_ok=True)
    zip_path = out_dir / f"synspectra-{pack_name}{suffix}.zip"

    manifest = {
        "bundle_version": 2,
        "pack": pack_name,
        "platform": bundle_platform,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "resources": present_resources,
    }

    added: set[str] = set()
    file_count = 0
    print(f"[pack] Building {zip_path.name} ({', '.join(present_resources)}) ...")
    t0 = time.monotonic()
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr("offline_manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        for rid in present_resources:
            for rel in RESOURCE_PATHS[rid]:
                src = data_dir / rel
                if not src.exists():
                    continue
                file_count += add_path_to_zip(zf, src, f"payload/{rel}", added)

    elapsed = time.monotonic() - t0
    size_mb = zip_path.stat().st_size / (1024 * 1024)
    digest = sha256_file(zip_path)
    print(
        f"[pack] Done: {zip_path} ({size_mb:.1f} MB, {file_count} files, {elapsed:.1f}s)\n"
        f"       SHA-256: {digest}"
    )
    return zip_path


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Pack installed SynSpectra resources into portable offline .zip bundles for GitHub Releases."
    )
    parser.add_argument(
        "--data-dir",
        required=True,
        help="Path to the installed SynSpectra resource directory (e.g. .desktop-data).",
    )
    parser.add_argument(
        "--out-dir",
        default="dist-bundles",
        help="Directory to write generated .zip bundles (default: dist-bundles).",
    )
    parser.add_argument(
        "--pack",
        choices=("full", "core", "zh", "neosca", "all"),
        default="all",
        help="Which preset bundle(s) to generate.",
    )
    parser.add_argument(
        "--resources",
        default=None,
        help="Comma-separated custom resource IDs (overrides --pack).",
    )
    parser.add_argument(
        "--platform",
        default=None,
        help="Override platform key (default: current platform).",
    )
    args = parser.parse_args()

    data_dir = Path(args.data_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    plat = args.platform or current_platform_key()

    if args.resources:
        rids = [r.strip() for r in args.resources.split(",") if r.strip()]
        build_bundle(data_dir, out_dir, "custom", rids, plat)
        return 0

    packs = list(PACK_PRESETS.keys()) if args.pack == "all" else [args.pack]
    built = 0
    for pack in packs:
        try:
            build_bundle(data_dir, out_dir, pack, PACK_PRESETS[pack], plat)
            built += 1
        except FileNotFoundError as exc:
            print(f"[pack] Skipped '{pack}': {exc}")
    return 0 if built > 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
