import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";

import { pythonRel } from "./paths";
import type { Supervisor } from "./supervisor";

export interface ResourceInspection {
  ready: Record<string, boolean>;
  sizes: Record<string, number>;
}

export interface OfflineImportResult {
  imported: string[];
  inspection: ResourceInspection;
}

const STANZA_LANG_BY_ID: Record<string, string> = {
  stanza_model: "en",
  stanza_model_zh: "zh-hans",
};

const UDPIPE_FILE_BY_ID: Record<string, { file: string; minSize: number }> = {
  udpipe_model: { file: "english-ewt-ud-2.4-190531.udpipe", minSize: 16_000_000 },
  udpipe_model_zh: { file: "chinese-gsd-ud-2.4-190531.udpipe", minSize: 13_500_000 },
};

const REQUIRED_STANZA_PROCESSORS = ["tokenize", "pos", "lemma", "depparse"];

function safeStat(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function hasAnyPtFile(dir: string): boolean {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".pt")) {
        const st = safeStat(path.join(dir, entry.name));
        if (st && st.size > 1024) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Checks whether a managed Python venv is genuinely complete rather than a
 * half-bootstrapped directory left behind by a cancelled install.
 */
export function isManagedVenvComplete(venvDir: string): boolean {
  const pythonExe = path.join(venvDir, pythonRel());
  if (!fs.existsSync(pythonExe)) return false;

  const readyMarker = path.join(venvDir, ".python_runtime.ready");
  if (fs.existsSync(readyMarker)) return true;

  // Backward compatibility for complete venvs installed before the ready marker existed:
  // require all core runtime packages to be present in site-packages.
  const siteCandidates = [
    path.join(venvDir, "Lib", "site-packages"),
    path.join(venvDir, "lib", "python3.11", "site-packages"),
  ];
  for (const site of siteCandidates) {
    if (!fs.existsSync(site)) continue;
    const requiredPkgs = ["stanza", "torch", "quansyn", "ufal"];
    if (requiredPkgs.every((pkg) => fs.existsSync(path.join(site, pkg)))) {
      return true;
    }
  }
  return false;
}

function isStanzaComplete(stanzaRoot: string, lang: string): boolean {
  const langDir = path.join(stanzaRoot, lang);
  if (!fs.existsSync(langDir)) return false;
  if (fs.existsSync(path.join(langDir, ".ready.json"))) return true;
  // Backward compatibility for existing Stanza installs without .ready.json:
  // every required processor folder must contain at least one non-empty .pt file.
  return REQUIRED_STANZA_PROCESSORS.every((proc) =>
    hasAnyPtFile(path.join(langDir, proc)),
  );
}

function isUdpipeComplete(modelsDir: string, file: string, minSize: number): boolean {
  const st = safeStat(path.join(modelsDir, file));
  return Boolean(st && st.isFile() && st.size >= minSize);
}

function isJreComplete(dataDir: string): boolean {
  const javaBin = process.platform === "win32" ? "java.exe" : "java";
  return (
    fs.existsSync(path.join(dataDir, "java", "bin", javaBin)) ||
    fs.existsSync(path.join(dataDir, "java", "Contents", "Home", "bin", javaBin))
  );
}

function hasJarInDir(dir: string, prefix: string): boolean {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name.toLowerCase().startsWith(prefix) &&
        entry.name.toLowerCase().endsWith(".jar")
      ) {
        const st = safeStat(path.join(dir, entry.name));
        if (st && st.size > 10_000) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function readJsonSafe(filePath: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + ".tmp." + String(process.pid);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export function inspectResources(
  dataDir: string,
  repoVenvPython: string | null,
): ResourceInspection {
  const venvDir = path.join(dataDir, "venv");
  const stanzaRoot = path.join(dataDir, "stanza_resources");
  const modelsDir = path.join(dataDir, "models");

  const ready: Record<string, boolean> = {
    python: Boolean(repoVenvPython && fs.existsSync(repoVenvPython)) || isManagedVenvComplete(venvDir),
    stanza_model: isStanzaComplete(stanzaRoot, "en"),
    stanza_model_zh: isStanzaComplete(stanzaRoot, "zh-hans"),
    udpipe_model: isUdpipeComplete(
      modelsDir,
      UDPIPE_FILE_BY_ID.udpipe_model.file,
      UDPIPE_FILE_BY_ID.udpipe_model.minSize,
    ),
    udpipe_model_zh: isUdpipeComplete(
      modelsDir,
      UDPIPE_FILE_BY_ID.udpipe_model_zh.file,
      UDPIPE_FILE_BY_ID.udpipe_model_zh.minSize,
    ),
    jre: isJreComplete(dataDir),
    stanford_parser: hasJarInDir(path.join(dataDir, "stanford", "parser"), "stanford-parser"),
    stanford_tregex: hasJarInDir(path.join(dataDir, "stanford", "tregex"), "stanford-tregex"),
  };

  return { ready, sizes: {} };
}

function removePathStrict(targetPath: string): void {
  if (!fs.existsSync(targetPath)) return;
  fs.rmSync(targetPath, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 150,
  });
  if (fs.existsSync(targetPath)) {
    throw new Error(`Failed to remove ${targetPath}; file may be locked by another process.`);
  }
}

export function cleanupPartialDownloads(dataDir: string): void {
  const downloadsDir = path.join(dataDir, "downloads");
  if (!fs.existsSync(downloadsDir)) return;
  try {
    for (const entry of fs.readdirSync(downloadsDir, { withFileTypes: true })) {
      if (entry.name.endsWith(".part") || entry.name.includes("-staging")) {
        try {
          fs.rmSync(path.join(downloadsDir, entry.name), {
            recursive: true,
            force: true,
            maxRetries: 4,
            retryDelay: 100,
          });
        } catch {
          /* best effort */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Deletes a resource natively from the Electron carrier process so Windows
 * never hits self-locking errors when deleting the managed Python venv.
 */
export function deleteResourceNative(
  dataDir: string,
  resourceId: string,
  supervisor: Supervisor,
  cancelBootstrap: () => boolean,
): void {
  // Release any active locks held by managed child processes or uv.
  if (resourceId === "python" || resourceId === "python_runtime") {
    cancelBootstrap();
    supervisor.killAll();
  }

  const targets: string[] = [];
  if (resourceId === "python" || resourceId === "python_runtime") {
    targets.push(
      path.join(dataDir, "venv"),
      path.join(dataDir, "runtime"),
      path.join(dataDir, "uv-cache"),
    );
  } else if (resourceId in STANZA_LANG_BY_ID) {
    const lang = STANZA_LANG_BY_ID[resourceId];
    targets.push(path.join(dataDir, "stanza_resources", lang));
  } else if (resourceId in UDPIPE_FILE_BY_ID) {
    const file = UDPIPE_FILE_BY_ID[resourceId].file;
    targets.push(path.join(dataDir, "models", file));
  } else if (resourceId === "jre") {
    targets.push(path.join(dataDir, "java"));
  } else if (resourceId === "stanford_parser") {
    targets.push(path.join(dataDir, "stanford", "parser"));
  } else if (resourceId === "stanford_tregex") {
    targets.push(path.join(dataDir, "stanford", "tregex"));
  } else {
    throw new Error(`Unknown resource id: ${resourceId}`);
  }

  for (const target of targets) {
    removePathStrict(target);
  }

  // Keep install_state.json and environment.json in sync so resource_manager
  // never believes a deleted resource is still installed.
  const stateKeys =
    resourceId === "python" ? ["python", "python_runtime"] : [resourceId];

  const statePath = path.join(dataDir, "install_state.json");
  if (fs.existsSync(statePath)) {
    const state = readJsonSafe(statePath);
    for (const key of stateKeys) delete state[key];
    writeJsonAtomic(statePath, state);
  }

  const envPath = path.join(dataDir, "environment.json");
  if (fs.existsSync(envPath)) {
    const envDoc = readJsonSafe(envPath);
    const resourcesObj = envDoc.resources as Record<string, unknown> | undefined;
    if (resourcesObj && typeof resourcesObj === "object") {
      for (const key of stateKeys) delete resourcesObj[key];
      writeJsonAtomic(envPath, envDoc);
    }
  }
}

function currentPlatformKey(): string {
  if (process.platform === "win32") return process.arch === "x64" ? "windows-x64" : "windows-x86";
  if (process.platform === "darwin") return process.arch === "arm64" ? "macos-arm64" : "macos-x64";
  return process.arch === "x64" ? "linux-x64" : "linux-x86";
}

function runCommandAsync(program: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${program} exited with code ${String(code)}: ${stderr.trim()}`));
    });
  });
}

async function extractZipNative(zipPath: string, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === "win32") {
    try {
      // Built-in Windows bsdtar handles zip archives significantly faster than PowerShell.
      await runCommandAsync("tar", ["-xf", zipPath, "-C", destDir]);
      return;
    } catch {
      await runCommandAsync("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ]);
      return;
    }
  }
  await runCommandAsync("unzip", ["-q", "-o", zipPath, "-d", destDir]);
}

function findRuntimePythonHome(runtimeDir: string): string | null {
  if (!fs.existsSync(runtimeDir)) return null;
  const targetName = process.platform === "win32" ? "python.exe" : "python3";
  const queue: Array<{ dir: string; depth: number }> = [{ dir: runtimeDir, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth > 5) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur.dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === targetName) {
        return cur.dir;
      }
      if (entry.isDirectory()) {
        queue.push({ dir: full, depth: cur.depth + 1 });
      }
    }
  }
  return null;
}

function relocateVenvConfig(dataDir: string): void {
  const cfgPath = path.join(dataDir, "venv", "pyvenv.cfg");
  const runtimeHome = findRuntimePythonHome(path.join(dataDir, "runtime"));
  if (!fs.existsSync(cfgPath) || !runtimeHome) return;
  const content = fs.readFileSync(cfgPath, "utf8");
  const updated = content.replace(/^home\s*=.*$/m, `home = ${runtimeHome}`);
  fs.writeFileSync(cfgPath, updated, "utf8");
}

function replaceDirOrFile(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) {
    fs.rmSync(dest, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.cpSync(src, dest, { recursive: true, force: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

/**
 * Imports a SynSpectra offline resource bundle (.zip) directly from the Electron
 * carrier without requiring an existing Python runtime.
 */
export async function importOfflineBundleNative(options: {
  bundlePath: string;
  dataDir: string;
  repoVenvPython: string | null;
  emitResource: (id: string, status: string, detail: string) => void;
  logLine: (level: string, message: string) => void;
}): Promise<OfflineImportResult> {
  const { bundlePath, dataDir, repoVenvPython, emitResource, logLine } = options;
  if (!fs.existsSync(bundlePath)) {
    throw new Error(`Offline bundle not found: ${bundlePath}`);
  }
  const downloadsDir = path.join(dataDir, "downloads");
  fs.mkdirSync(downloadsDir, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(downloadsDir, "offline-import-staging-"));

  try {
    logLine("info", `Extracting offline bundle: ${path.basename(bundlePath)}`);
    await extractZipNative(bundlePath, stagingDir);

    const manifestPath = path.join(stagingDir, "offline_manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error("Invalid offline bundle: offline_manifest.json not found.");
    }
    const manifest = readJsonSafe(manifestPath);
    const bundlePlatform = String(manifest.platform ?? "all");
    const localPlatform = currentPlatformKey();
    if (bundlePlatform !== "all" && bundlePlatform !== localPlatform) {
      throw new Error(
        `Bundle platform (${bundlePlatform}) does not match this system (${localPlatform}).`,
      );
    }

    const resources = Array.isArray(manifest.resources)
      ? manifest.resources.map(String)
      : [];
    if (resources.length === 0) {
      throw new Error("Offline bundle contains no resources.");
    }

    const payloadDir = path.join(stagingDir, "payload");
    const imported: string[] = [];
    const statePath = path.join(dataDir, "install_state.json");
    const state = fs.existsSync(statePath) ? readJsonSafe(statePath) : {};

    for (const rid of resources) {
      emitResource(rid === "python_runtime" ? "python_runtime" : rid, "extracting", "Importing offline bundle");
      if (rid === "python" || rid === "python_runtime") {
        replaceDirOrFile(path.join(payloadDir, "runtime"), path.join(dataDir, "runtime"));
        replaceDirOrFile(path.join(payloadDir, "venv"), path.join(dataDir, "venv"));
        relocateVenvConfig(dataDir);
        const readyMarker = path.join(dataDir, "venv", ".python_runtime.ready");
        fs.writeFileSync(
          readyMarker,
          JSON.stringify({ importedOffline: true, completedAt: new Date().toISOString() }, null, 2),
          "utf8",
        );
        emitResource("python_runtime", "ready", path.join(dataDir, "venv", pythonRel()));
        imported.push("python");
      } else if (rid in STANZA_LANG_BY_ID) {
        const lang = STANZA_LANG_BY_ID[rid];
        const stanzaTarget = path.join(dataDir, "stanza_resources");
        fs.mkdirSync(stanzaTarget, { recursive: true });
        const stagedResJson = path.join(payloadDir, "stanza_resources", "resources.json");
        if (fs.existsSync(stagedResJson)) {
          fs.copyFileSync(stagedResJson, path.join(stanzaTarget, "resources.json"));
        }
        const finalLang = path.join(stanzaTarget, lang);
        replaceDirOrFile(path.join(payloadDir, "stanza_resources", lang), finalLang);
        writeJsonAtomic(path.join(finalLang, ".ready.json"), {
          language: lang,
          imported_offline: true,
          completed_at: new Date().toISOString(),
        });
        state[rid] = { status: "ready", version: "latest", path: finalLang, kind: "stanza" };
        emitResource(rid, "ready", finalLang);
        imported.push(rid);
      } else if (rid in UDPIPE_FILE_BY_ID) {
        const file = UDPIPE_FILE_BY_ID[rid].file;
        const dest = path.join(dataDir, "models", file);
        replaceDirOrFile(path.join(payloadDir, "models", file), dest);
        state[rid] = { status: "ready", version: file.replace(/\.udpipe$/, ""), path: dest, kind: "file" };
        emitResource(rid, "ready", dest);
        imported.push(rid);
      } else if (rid === "jre") {
        const dest = path.join(dataDir, "java");
        replaceDirOrFile(path.join(payloadDir, "java"), dest);
        state[rid] = { status: "ready", version: "17.0.20+8", path: dest, kind: "archive" };
        emitResource(rid, "ready", dest);
        imported.push(rid);
      } else if (rid === "stanford_parser") {
        const dest = path.join(dataDir, "stanford", "parser");
        replaceDirOrFile(path.join(payloadDir, "stanford", "parser"), dest);
        state[rid] = { status: "ready", version: "4.2.0", path: dest, kind: "archive" };
        emitResource(rid, "ready", dest);
        imported.push(rid);
      } else if (rid === "stanford_tregex") {
        const dest = path.join(dataDir, "stanford", "tregex");
        replaceDirOrFile(path.join(payloadDir, "stanford", "tregex"), dest);
        state[rid] = { status: "ready", version: "4.2.0", path: dest, kind: "archive" };
        emitResource(rid, "ready", dest);
        imported.push(rid);
      }
    }

    writeJsonAtomic(statePath, state);
    logLine("info", `Offline import finished: ${imported.join(", ")}`);
    return {
      imported,
      inspection: inspectResources(dataDir, repoVenvPython),
    };
  } finally {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      /* best effort */
    }
  }
}
