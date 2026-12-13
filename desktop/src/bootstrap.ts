import { spawn, spawnSync, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";

import { isManagedVenvComplete } from "./resources";

export type MirrorMode = "china" | "official";

export interface BootstrapOptions {
  uvPath: string;
  requirements: string;
  pythonVersion: string;
  dataDir: string;
  mirror?: MirrorMode;
  emitResource: (id: string, status: string, detail: string) => void;
  emitError: (code: string, title: string, detail: string, suggestion: string) => void;
  logLine: (level: string, message: string) => void;
}

const CHINA_PYTHON_MIRROR =
  "https://mirror.nju.edu.cn/github-release/astral-sh/python-build-standalone";
const CHINA_PYPI_INDEX = "https://mirrors.aliyun.com/pypi/simple";
const CHINA_PYPI_FALLBACK = "https://mirrors.cloud.tencent.com/pypi/simple";
const CHINA_TORCH_PRIMARY = "https://mirror.sjtu.edu.cn/pytorch-wheels/cpu/";
const CHINA_TORCH_FALLBACK = "https://mirror.nju.edu.cn/pytorch/whl/cpu/";
const OFFICIAL_PYPI_INDEX = "https://pypi.org/simple";
const OFFICIAL_TORCH_INDEX = "https://download.pytorch.org/whl/cpu";

let activeChild: ChildProcess | null = null;
let bootstrapAborted = false;

function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    /* already exited */
  }
}

export function cancelBootstrapRuntime(): boolean {
  if (!activeChild) return false;
  bootstrapAborted = true;
  const child = activeChild;
  activeChild = null;
  killChildTree(child);
  return true;
}

function summarizeUvLine(line: string): { status?: string; detail?: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (/^Downloading\s+/i.test(trimmed)) {
    return { status: "downloading", detail: trimmed };
  }
  if (/^(Downloaded|Prepared|Resolved|Installed|Installing|Building|Unpacking)\s+/i.test(trimmed)) {
    return { status: "installing", detail: trimmed };
  }
  return null;
}

function runUv(
  uvPath: string,
  args: string[],
  env: Record<string, string>,
  logLine: (level: string, message: string) => void,
  onLine?: (line: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (bootstrapAborted) {
      reject(new Error("BOOTSTRAP_CANCELLED"));
      return;
    }
    const child = spawn(uvPath, args, {
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = child;
    const read = (stream: NodeJS.ReadableStream | null, level: string) => {
      if (!stream) return;
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buf += chunk;
        const parts = buf.split(/\r\n|\r|\n/);
        buf = parts.pop() ?? "";
        for (const raw of parts) {
          const line = raw.trim();
          if (!line) continue;
          logLine(level, line);
          onLine?.(line);
        }
      });
      stream.on("end", () => {
        const line = buf.trim();
        if (line) {
          logLine(level, line);
          onLine?.(line);
        }
      });
    };
    read(child.stdout, "info");
    read(child.stderr, "info");
    child.on("error", (err) => {
      if (activeChild === child) activeChild = null;
      reject(err);
    });
    child.on("exit", (code) => {
      if (activeChild === child) activeChild = null;
      if (bootstrapAborted) {
        reject(new Error("BOOTSTRAP_CANCELLED"));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error("uv exited with code " + String(code)));
      }
    });
  });
}

/**
 * Bootstraps the managed Python runtime with uv, mirroring the former Tauri
 * implementation: uv python install -> uv venv -> uv pip install (hashes).
 * Progress is reported through resource events on the python_runtime id.
 */
export function startBootstrapRuntime(options: BootstrapOptions): void {
  const { uvPath, requirements, pythonVersion, dataDir } = options;
  const mirror: MirrorMode = options.mirror === "china" ? "china" : "official";
  const runtimeDir = path.join(dataDir, "runtime");
  const cacheDir = path.join(dataDir, "uv-cache");
  const venvDir = path.join(dataDir, "venv");
  const pythonRel = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
  const venvPython = path.join(venvDir, pythonRel);

  if (isManagedVenvComplete(venvDir)) {
    options.emitResource("python_runtime", "ready", venvPython);
    return;
  }

  if (activeChild) {
    options.logLine("warning", "Python runtime bootstrap is already in progress.");
    return;
  }

  bootstrapAborted = false;
  // If a previous bootstrap was cancelled mid-way (no ready marker), rebuild cleanly.
  const readyMarker = path.join(venvDir, ".python_runtime.ready");
  const hasVenv = fs.existsSync(venvPython);
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(venvDir, { recursive: true });

  const baseEnv: Record<string, string> = {
    UV_PYTHON_INSTALL_DIR: runtimeDir,
    UV_CACHE_DIR: cacheDir,
    UV_DEFAULT_INDEX: mirror === "china" ? CHINA_PYPI_INDEX : OFFICIAL_PYPI_INDEX,
    UV_HTTP_TIMEOUT: mirror === "china" ? "30" : "120",
    PYTHONUTF8: "1",
  };

  const mirrorLabel = mirror === "china" ? "China mirror" : "Official PyPI";

  const handleUvLine = (stepPrefix: string) => (line: string) => {
    const summary = summarizeUvLine(line);
    if (!summary?.detail) return;
    options.emitResource(
      "python_runtime",
      summary.status ?? "installing",
      `${stepPrefix} ${summary.detail}`,
    );
  };

  void (async () => {
    try {
      if (!hasVenv) {
        options.emitResource(
          "python_runtime",
          "downloading",
          `[1/3] Downloading managed Python ${pythonVersion} (${mirrorLabel})`,
        );
        if (mirror === "china") {
          try {
            await runUv(
              uvPath,
              ["python", "install", pythonVersion],
              { ...baseEnv, UV_PYTHON_INSTALL_MIRROR: CHINA_PYTHON_MIRROR },
              options.logLine,
              handleUvLine("[1/3]"),
            );
          } catch (mirrorErr) {
            if (bootstrapAborted) throw mirrorErr;
            options.logLine(
              "warning",
              `China Python mirror failed (${String(mirrorErr)}); falling back to official source.`,
            );
            options.emitResource(
              "python_runtime",
              "downloading",
              `[1/3] Retrying Python ${pythonVersion} from official source`,
            );
            await runUv(
              uvPath,
              ["python", "install", pythonVersion],
              baseEnv,
              options.logLine,
              handleUvLine("[1/3]"),
            );
          }
        } else {
          await runUv(
            uvPath,
            ["python", "install", pythonVersion],
            baseEnv,
            options.logLine,
            handleUvLine("[1/3]"),
          );
        }
        options.emitResource(
          "python_runtime",
          "installing",
          "[2/3] Creating virtual environment",
        );
        await runUv(
          uvPath,
          ["venv", "--python", pythonVersion, venvDir],
          baseEnv,
          options.logLine,
          handleUvLine("[2/3]"),
        );
      }

      options.emitResource(
        "python_runtime",
        "downloading",
        `[3/3] Downloading & installing Python packages (${mirrorLabel})`,
      );
      const buildPipArgs = (torchIndex: string, strategy?: string): string[] => {
        const args = [
          "pip",
          "install",
          "--python",
          venvPython,
          "--require-hashes",
          "-r",
          requirements,
          "--extra-index-url",
          torchIndex,
        ];
        if (strategy) args.push("--index-strategy", strategy);
        return args;
      };

      if (mirror === "china") {
        // Query ONLY fast China mirrors first (unsafe-first-match stops on first
        // hit instead of waiting for slow/blocked official PyPI/PyTorch hosts).
        const attempts: Array<{ label: string; pypi: string; torch: string; timeout: string }> = [
          { label: "Aliyun + SJTU", pypi: CHINA_PYPI_INDEX, torch: CHINA_TORCH_PRIMARY, timeout: "30" },
          { label: "Tencent + NJU", pypi: CHINA_PYPI_FALLBACK, torch: CHINA_TORCH_FALLBACK, timeout: "45" },
          { label: "Official fallback", pypi: OFFICIAL_PYPI_INDEX, torch: OFFICIAL_TORCH_INDEX, timeout: "120" },
        ];
        let lastErr: unknown = null;
        for (const attempt of attempts) {
          if (bootstrapAborted) throw new Error("BOOTSTRAP_CANCELLED");
          options.emitResource(
            "python_runtime",
            "downloading",
            `[3/3] Installing Python packages (${attempt.label})`,
          );
          try {
            await runUv(
              uvPath,
              buildPipArgs(attempt.torch, "unsafe-first-match"),
              {
                ...baseEnv,
                UV_DEFAULT_INDEX: attempt.pypi,
                UV_HTTP_TIMEOUT: attempt.timeout,
              },
              options.logLine,
              handleUvLine("[3/3]"),
            );
            lastErr = null;
            break;
          } catch (err) {
            if (bootstrapAborted) throw err;
            lastErr = err;
            options.logLine(
              "warning",
              `uv pip install failed on ${attempt.label} (${String(err)}); trying next mirror.`,
            );
          }
        }
        if (lastErr !== null) throw lastErr;
      } else {
        await runUv(
          uvPath,
          buildPipArgs(OFFICIAL_TORCH_INDEX),
          baseEnv,
          options.logLine,
          handleUvLine("[3/3]"),
        );
      }
      // Mark the managed runtime as complete ONLY after every dependency passed hash verification.
      fs.writeFileSync(
        readyMarker,
        JSON.stringify({ pythonVersion, completedAt: new Date().toISOString() }, null, 2),
        "utf8",
      );
      // Remove downloaded wheel archives after installation to save ~400-600 MB of disk space.
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        /* non-fatal cleanup */
      }
      options.emitResource("python_runtime", "ready", venvPython);
    } catch (err) {
      if (bootstrapAborted || (err instanceof Error && err.message === "BOOTSTRAP_CANCELLED")) {
        // Clean up any half-built venv so readiness checks can never mistake it for installed.
        if (!fs.existsSync(readyMarker)) {
          try {
            fs.rmSync(venvDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
          } catch {
            /* best effort */
          }
        }
        options.logLine("info", "Python runtime bootstrap cancelled.");
        options.emitResource("python_runtime", "not_installed", "Cancelled");
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      options.emitError(
        "BOOTSTRAP_FAILED",
        message,
        "",
        "Check the network connection, switch download mirror, or inspect logs.",
      );
    }
  })();
}
