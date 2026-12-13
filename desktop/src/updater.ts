import { spawn } from "child_process";
import { app, shell } from "electron";
import * as fs from "fs";
import * as path from "path";

import type { MirrorMode } from "./bootstrap";

const GITHUB_OWNER = "duanjiangDJ";
const GITHUB_REPO = "synspectra";
const RELEASE_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const USER_AGENT = "SynSpectra-Updater/1.2";

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  releaseNotes: string;
  assetName: string | null;
  assetSize: number;
  downloadUrl: string | null;
}

interface GithubAsset {
  name?: string;
  size?: number;
  browser_download_url?: string;
}

interface GithubRelease {
  tag_name?: string;
  html_url?: string;
  body?: string;
  assets?: GithubAsset[];
}

let activeAbort: AbortController | null = null;
let downloadedInstallerPath: string | null = null;

function parseSemver(version: string): [number, number, number] {
  const cleaned = version.trim().replace(/^v/i, "").split("-", 1)[0];
  const parts = cleaned.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

function pickPlatformAsset(assets: GithubAsset[]): GithubAsset | null {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "win32") {
    return (
      assets.find((a) => /setup\.exe$/i.test(a.name ?? "")) ??
      assets.find((a) => /\.exe$/i.test(a.name ?? "")) ??
      null
    );
  }
  if (platform === "darwin") {
    const archTag = arch === "arm64" ? "arm64" : "x64";
    return (
      assets.find((a) => /\.dmg$/i.test(a.name ?? "") && (a.name ?? "").includes(archTag)) ??
      assets.find((a) => /\.dmg$/i.test(a.name ?? "")) ??
      null
    );
  }
  return (
    assets.find((a) => /\.AppImage$/i.test(a.name ?? "")) ??
    assets.find((a) => /\.deb$/i.test(a.name ?? "")) ??
    null
  );
}

function mirrorUrlsFor(url: string, mirror: MirrorMode): string[] {
  const mirrors = [
    `https://gh-proxy.com/${url}`,
    `https://ghfast.top/${url}`,
  ];
  return mirror === "china" ? [...mirrors, url] : [url, ...mirrors];
}

function urlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export async function checkForUpdates(): Promise<UpdateInfo> {
  const currentVersion = app.getVersion();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(RELEASE_API_URL, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/vnd.github+json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GitHub API returned HTTP ${res.status}`);
    }
    const release = (await res.json()) as GithubRelease;
    const latestVersion = (release.tag_name ?? currentVersion).replace(/^v/i, "");
    const asset = pickPlatformAsset(release.assets ?? []);
    return {
      currentVersion,
      latestVersion,
      hasUpdate: isNewerVersion(latestVersion, currentVersion),
      releaseUrl:
        release.html_url ??
        `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
      releaseNotes: (release.body ?? "").slice(0, 4000),
      assetName: asset?.name ?? null,
      assetSize: Number(asset?.size ?? 0),
      downloadUrl: asset?.browser_download_url ?? null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function cancelUpdateDownload(): boolean {
  if (!activeAbort) return false;
  activeAbort.abort();
  activeAbort = null;
  return true;
}

export function startUpdateDownload(options: {
  downloadUrl: string;
  assetName: string;
  assetSize: number;
  dataDir: string;
  mirror: MirrorMode;
  emit: (payload: Record<string, unknown>) => void;
  logLine: (level: string, message: string) => void;
}): void {
  if (activeAbort) {
    options.logLine("warning", "An update download is already in progress.");
    return;
  }
  const updatesDir = path.join(options.dataDir, "updates");
  fs.mkdirSync(updatesDir, { recursive: true });
  const safeName = path.basename(options.assetName);
  const destPath = path.join(updatesDir, safeName);
  const partPath = destPath + ".part";

  const controller = new AbortController();
  activeAbort = controller;
  downloadedInstallerPath = null;

  void (async () => {
    const urls = mirrorUrlsFor(options.downloadUrl, options.mirror);
    let lastError: unknown = null;
    try {
      for (const candidateUrl of urls) {
        if (controller.signal.aborted) throw new Error("UPDATE_CANCELLED");
        const host = urlHost(candidateUrl);
        options.emit({
          type: "update",
          status: "downloading",
          bytes_done: 0,
          bytes_total: options.assetSize,
          detail: `Connecting to ${host}`,
        });
        try {
          const res = await fetch(candidateUrl, {
            headers: { "User-Agent": USER_AGENT },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status} from ${host}`);
          }
          const total =
            Number(res.headers.get("content-length") || 0) || options.assetSize;
          const out = fs.createWriteStream(partPath);
          const reader = res.body.getReader();
          let done = 0;
          let lastEmit = 0;
          try {
            while (true) {
              const { done: streamDone, value } = await reader.read();
              if (streamDone) break;
              if (value) {
                out.write(Buffer.from(value));
                done += value.byteLength;
                const now = Date.now();
                if (now - lastEmit >= 100) {
                  lastEmit = now;
                  options.emit({
                    type: "update",
                    status: "downloading",
                    bytes_done: done,
                    bytes_total: total,
                    detail: host,
                  });
                }
              }
            }
          } finally {
            await new Promise<void>((resolve) => out.end(() => resolve()));
          }
          if (options.assetSize > 0 && done < options.assetSize * 0.98) {
            throw new Error(`Incomplete download (${done}/${options.assetSize} bytes)`);
          }
          fs.renameSync(partPath, destPath);
          downloadedInstallerPath = destPath;
          options.emit({
            type: "update",
            status: "downloaded",
            bytes_done: done,
            bytes_total: total || done,
            file_path: destPath,
            detail: safeName,
          });
          lastError = null;
          break;
        } catch (err) {
          if (controller.signal.aborted) throw new Error("UPDATE_CANCELLED");
          lastError = err;
          options.logLine("warning", `Update download failed (${host}): ${String(err)}`);
          try {
            if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
          } catch {
            /* ignore */
          }
        }
      }
      if (lastError !== null) {
        throw lastError;
      }
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        /* ignore */
      }
      if (controller.signal.aborted || (err instanceof Error && err.message === "UPDATE_CANCELLED")) {
        options.emit({ type: "update", status: "cancelled", detail: "Cancelled" });
        return;
      }
      options.emit({
        type: "update",
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (activeAbort === controller) activeAbort = null;
    }
  })();
}

export async function installDownloadedUpdate(
  filePathOverride?: string,
): Promise<boolean> {
  const target = filePathOverride || downloadedInstallerPath;
  if (!target || !fs.existsSync(target)) {
    throw new Error("Downloaded installer file not found.");
  }
  if (process.platform === "win32") {
    const child = spawn(target, [], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    setTimeout(() => {
      app.quit();
    }, 300);
    return true;
  }
  await shell.openPath(target);
  return true;
}
