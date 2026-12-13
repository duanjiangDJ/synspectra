import { get } from "svelte/store";

import {
  backendPaths,
  bulkInstalling,
  cancelledChildIds,
  pendingInstallAll,
  resourceDir,
  categories,
  corpusImporting,
  corpusMutation,
  corpusScan,
  corpusScanning,
  currentChildId,
  defaultLanguage,
  exportDependencies,
  forceRerun,
  languageForCategory,
  lastTaskStatus,
  methods,
  progress,
  rawLogs,
  resourceChildIds,
  resourceDetails,
  resourceErrors,
  resourceLogs,
  resourceProgress,
  resourceStatuses,
  resourceTasks,
  resultDir,
  resultFiles,
  sourceDir,
  taskRunning,
  updateState,
} from "./appState";
import {
  getBackendPaths,
  killBackend,
  listCsvFiles,
  onBackendEvent,
  onBackendRaw,
  pathExists,
  scanSourceTree,
  spawnBackend,
  type SpawnRequest,
} from "./backend";
import {
  languageOption,
  languagesInUse,
  leoModelPath,
  stanzaModelDir,
} from "./languages";
import {
  clearBulkState,
  installAllResources,
  refreshResourceReadiness,
} from "./resources";
import { addToast } from "./ui";

let listening = false;
const speedSamples = new Map<string, { lastDone: number; lastAt: number; speedBps: number }>();

function appendRaw(line: string): void {
  rawLogs.update((items) => [...items.slice(-399), line]);
}

function appendResourceLog(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  resourceLogs.update((items) => [...items.slice(-119), trimmed]);
}

function updateSpeedSample(id: string, done: number, total: number): { speedBps: number; etaSec: number | null } {
  const now = performance.now();
  const prev = speedSamples.get(id);
  let speedBps = prev?.speedBps ?? 0;
  if (prev && done >= prev.lastDone) {
    const dtSec = (now - prev.lastAt) / 1000;
    if (dtSec >= 0.15) {
      const instant = (done - prev.lastDone) / dtSec;
      speedBps = speedBps > 0 ? speedBps * 0.7 + instant * 0.3 : instant;
      speedSamples.set(id, { lastDone: done, lastAt: now, speedBps });
    }
  } else {
    speedSamples.set(id, { lastDone: done, lastAt: now, speedBps: 0 });
  }
  const remaining = total > done ? total - done : 0;
  const etaSec = speedBps > 1024 && remaining > 0 ? Math.ceil(remaining / speedBps) : null;
  return { speedBps, etaSec };
}

function refreshResults(): void {
  const dir = get(resultDir);
  if (!dir) return;
  listCsvFiles(dir)
    .then((files) => resultFiles.set(files))
    .catch(() => {});
}

function mapResourceStatus(status: string): string {
  if (status === "downloading") return "downloading";
  if (status === "verifying") return "verifying";
  if (status === "extracting") return "extracting";
  if (status === "installing") return "installing";
  return status;
}

export function startListening(): void {
  if (listening) return;
  listening = true;

  onBackendRaw((line) => {
    appendRaw(line);
  });

  onBackendEvent((line) => {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event.type === "progress") {
      progress.set({
        done: Number(event.done ?? 0),
        total: Number(event.total ?? 0),
        file: String(event.file ?? ""),
        stage: String(event.stage ?? ""),
        category: String(event.category ?? ""),
        stageMessage: get(progress)?.stageMessage ?? "",
      });
    } else if (event.type === "stage") {
      // Keep the run stats (current file / stage / category) live from the
      // backend stage events, not only from per-file progress events.
      const stage = String(event.stage ?? "");
      const message = String(event.message ?? "");
      progress.update((current) => ({
        done: current?.done ?? 0,
        total: current?.total ?? 0,
        file: stage === "file" ? message.split(":")[0].trim() : current?.file ?? "",
        stage,
        category: stage === "category" ? message.replace(/^Starting to process category:\s*/i, "").trim() : current?.category ?? "",
        stageMessage: message,
      }));
    } else if (event.type === "update") {
      const status = String(event.status ?? "");
      const detail = String(event.detail ?? "");
      if (status === "downloading") {
        const done = Number(event.bytes_done ?? 0);
        const total = Number(event.bytes_total ?? 0);
        const { speedBps } = updateSpeedSample("__app_update__", done, total);
        updateState.update((cur) => ({
          ...cur,
          status: "downloading",
          done,
          total,
          speedBps,
          detail,
        }));
      } else if (status === "downloaded") {
        speedSamples.delete("__app_update__");
        const done = Number(event.bytes_done ?? 0);
        const total = Number(event.bytes_total ?? done);
        updateState.update((cur) => ({
          ...cur,
          status: "downloaded",
          done,
          total,
          speedBps: 0,
          detail,
          filePath: String(event.file_path ?? ""),
        }));
        addToast("success", "Update downloaded and ready to install", 5000);
      } else if (status === "cancelled") {
        speedSamples.delete("__app_update__");
        updateState.update((cur) => ({
          ...cur,
          status: cur.info?.hasUpdate ? "available" : "idle",
          done: 0,
          total: 0,
          speedBps: 0,
          detail: "",
          filePath: null,
        }));
      } else if (status === "error") {
        speedSamples.delete("__app_update__");
        updateState.update((cur) => ({
          ...cur,
          status: "error",
          speedBps: 0,
          detail,
        }));
        addToast("error", "Update failed: " + detail.slice(0, 240), 8000);
      }
    } else if (event.type === "log") {
      const message = String(event.message ?? "");
      if (message) appendResourceLog(message);
    } else if (event.type === "resource") {
      // The shell bootstraps the managed runtime under "python_runtime";
      // the UI exposes the same resource as "python".
      const id =
        event.id === "python_runtime" ? "python" : String(event.id ?? "");
      const status = String(event.status ?? "");
      const detail = String(event.detail ?? "");
      const hasBytes =
        event.bytes_done !== undefined && event.bytes_total !== undefined;
      resourceStatuses.update((items) => ({
        ...items,
        [id]: mapResourceStatus(status),
      }));
      if (detail && status !== "ready" && status !== "not_installed") {
        resourceDetails.update((items) => ({ ...items, [id]: detail }));
      } else if (status === "ready" || status === "not_installed") {
        speedSamples.delete(id);
        resourceDetails.update((items) => {
          const next = { ...items };
          delete next[id];
          return next;
        });
      }
      if (status === "download_failed" || status === "install_failed") {
        speedSamples.delete(id);
        resourceErrors.update((items) => ({ ...items, [id]: detail }));
        appendResourceLog(`[error] ${id}: ${detail}`);
        addToast("error", id + ": " + detail.slice(0, 300), 8000);
      } else if (status === "ready") {
        resourceErrors.update((items) => {
          const next = { ...items };
          delete next[id];
          return next;
        });
        appendResourceLog(`[ready] ${id}`);
        addToast("success", id + " ready", 3000);
        void refreshResourceReadiness();
        if (id === "python") {
          // The managed venv now exists: refresh backend paths so buttons,
          // corpus import and runs unblock immediately.
          const paths = get(backendPaths);
          if (paths) {
            const dataDir = get(resourceDir) || paths.data_dir;
            void getBackendPaths(dataDir).then((fresh) => {
              backendPaths.set(fresh);
              // A pending install-all continues automatically once Python is ready.
              if (get(pendingInstallAll)) {
                pendingInstallAll.set(false);
                void installAllResources();
              }
            });
          }
        }
      } else {
        resourceErrors.update((items) => {
          const next = { ...items };
          delete next[id];
          return next;
        });
        if (status === "not_installed" && id === "python") {
          clearBulkState();
        }
      }
      if (hasBytes) {
        const done = Number(event.bytes_done);
        const total = Number(event.bytes_total);
        const { speedBps, etaSec } = updateSpeedSample(id, done, total);
        resourceProgress.update((items) => ({
          ...items,
          [id]: { done, total, speedBps, etaSec },
        }));
      } else {
        resourceProgress.update((items) => ({
          ...items,
          [id]: { done: 0, total: 0, speedBps: 0, etaSec: null },
        }));
      }
    } else if (event.type === "corpus") {
      if (event.event === "scan") {
        corpusScan.set({
          input: String(event.input ?? ""),
          groups: (
            event.groups as Array<{ name: string; file_count: number }>
          ).map((group) => ({ name: group.name, file_count: group.file_count })),
        });
        corpusScanning.set(false);
      } else if (event.event === "progress") {
        corpusScan.update((current) => ({
          input: current?.input ?? "",
          groups: current?.groups ?? [],
          progress: {
            done: Number(event.done ?? 0),
            total: Number(event.total ?? 0),
          },
        }));
      } else if (event.event === "done") {
        const imported = Number(event.imported ?? 0);
        const skipped = Number(event.skipped ?? 0);
        corpusImporting.set(false);
        // Clear the confirmation section immediately so the same scan result
        // cannot be imported twice, then trigger a live category refresh.
        corpusScan.set(null);
        corpusMutation.update((value) => value + 1);
        addToast(
          "success",
          "Imported " + imported + " file(s), skipped " + skipped,
        );
      } else if (event.event === "error") {
        corpusImporting.set(false);
        corpusScanning.set(false);
        addToast("error", String(event.detail ?? "Import failed"), 8000);
      } else if (event.event === "renamed" || event.event === "deleted") {
        addToast("info", event.event + ": " + String(event.new ?? event.name ?? ""));
        corpusMutation.update((value) => value + 1);
      }
    } else if (event.type === "child" && event.event === "exit") {
      const childId = Number(event.child_id ?? -1);
      const wasCancelled = cancelledChildIds.delete(childId);
      const tasks = get(resourceTasks);
      const label = tasks[childId];
      if (label) {
        resourceTasks.update((items) => {
          const next = { ...items };
          delete next[childId];
          return next;
        });
        resourceChildIds.update((items) => {
          const next = { ...items };
          for (const [rid, cid] of Object.entries(next)) {
            if (cid === childId) delete next[rid];
          }
          return next;
        });
        if (!wasCancelled) {
          const code = event.code === null ? null : Number(event.code);
          if (code === 0) {
            addToast("success", label + " finished", 5000);
          } else {
            addToast("error", label + " failed", 6000);
          }
        }
      } else if (get(bulkInstalling) && Object.keys(tasks).length === 0) {
        // Safety net for a missed registration race: never leave the UI
        // stuck in a bulk-installing state.
        bulkInstalling.set(false);
        resourceStatuses.update((items) => {
          const next = { ...items };
          for (const key of Object.keys(next)) {
            if (next[key] === "queued") delete next[key];
          }
          return next;
        });
        void refreshResourceReadiness();
        return;
      }
      if (Object.keys(get(resourceTasks)).length === 0) {
        bulkInstalling.set(false);
        resourceStatuses.update((items) => {
          const next = { ...items };
          for (const key of Object.keys(next)) {
            if (next[key] === "queued" || (wasCancelled && next[key] !== "ready")) {
              delete next[key];
            }
          }
          return next;
        });
        void refreshResourceReadiness();
      }
    } else if (event.type === "task" && event.event === "end") {
      taskRunning.set(false);
      currentChildId.set(null);
      if (event.status === "success") {
        lastTaskStatus.set("success");
        addToast("success", "Run completed");
      } else {
        lastTaskStatus.set("error");
        addToast("error", "Run failed");
      }
      refreshResults();
    } else if (event.type === "error") {
      if (event.code === "BOOTSTRAP_FAILED") {
        resourceStatuses.update((items) => ({ ...items, python: "error" }));
        clearBulkState();
      }
      lastTaskStatus.set("error");
      appendRaw(
        "[error] " +
          String(event.title ?? event.detail ?? "") +
          (event.suggestion ? " (" + String(event.suggestion) + ")" : ""),
      );
      addToast(
        "error",
        String(event.title ?? event.detail ?? "").slice(0, 300),
        8000,
      );
    }
  });
}

export async function startRun(): Promise<void> {
  const paths = get(backendPaths);
  const python = paths?.venv_python;
  const script = paths?.run_metrics;
  const source = get(sourceDir);
  const result = get(resultDir);
  if (!paths || !python || !script || !source || !result) {
    appendRaw(
      "[error] Missing prerequisites: configure the workspace and the Python runtime first.",
    );
    return;
  }

  const enabled = Object.entries(get(methods))
    .filter(([, value]) => value)
    .map(([key]) => key);
  if (enabled.length === 0) {
    appendRaw("[error] No method enabled.");
    return;
  }

  // Categories decide which language models are needed; refresh the list when
  // the Workspace page has not scanned the source directory yet.
  let categoryList = get(categories);
  if (categoryList.length === 0) {
    try {
      categoryList = await scanSourceTree(source);
      categories.set(categoryList);
    } catch {
      categoryList = [];
    }
  }
  const defaultLang = get(defaultLanguage);
  const languages = languagesInUse(
    categoryList,
    (name) => languageForCategory(source, name),
    defaultLang,
  );

  const required: Array<[string, string]> = [];
  const stanzaRoot = paths.env?.STANZA_RESOURCES_DIR ?? "";
  const modelsDir = paths.data_dir + "/models";
  if (enabled.includes("custom") || enabled.includes("quansyn")) {
    for (const language of languages) {
      required.push([
        "Stanza model (" + language + ")",
        stanzaRoot ? stanzaModelDir(stanzaRoot, language) : "",
      ]);
    }
  }
  if (enabled.includes("leo")) {
    for (const language of languages) {
      required.push(["UDPipe model (" + language + ")", leoModelPath(modelsDir, language)]);
    }
  }
  if (enabled.includes("neosca")) {
    required.push(
      ["Java runtime", paths.data_dir + "/java"],
      ["Stanford Parser", paths.data_dir + "/stanford/parser"],
      ["Stanford Tregex", paths.data_dir + "/stanford/tregex"],
    );
  }
  for (const [label, resourcePath] of required) {
    if (!resourcePath || !(await pathExists(resourcePath))) {
      appendRaw(
        "[error] Missing resource: " +
          label +
          " (" +
          resourcePath +
          "). Install it on the Resources page first.",
      );
      return;
    }
  }

  const args = [
    script,
    "--source-dir",
    source,
    "--result-dir",
    result,
    "--methods",
    enabled.join(","),
    "--language",
    defaultLang,
    "--log-format",
    "jsonl",
  ];
  const overrides = categoryList
    .map((category) => [category.name, languageForCategory(source, category.name)] as const)
    .filter(([, language]) => language !== defaultLang);
  if (overrides.length > 0) {
    args.push(
      "--category-languages",
      overrides.map(([name, language]) => name + "=" + language).join(","),
    );
  }
  if (enabled.includes("leo")) {
    args.push("--leo-model-folder", modelsDir);
  }
  if (enabled.includes("neosca") && languages.some((language) => !languageOption(language).neosca)) {
    appendRaw(
      "[info] NeoSCA only supports English; it will be skipped for categories in other languages.",
    );
  }
  if (get(forceRerun)) args.push("--no-resume");
  args.push(get(exportDependencies) ? "--export-dependencies" : "--no-export-dependencies");

  const request: SpawnRequest = {
    program: python,
    args,
    env: { ...(paths.env ?? {}), PYTHONUTF8: "1" },
  };
  appendRaw("> " + python + " " + args.join(" "));
  progress.set({ done: 0, total: 0, file: "", stage: "", category: "", stageMessage: "" });
  lastTaskStatus.set("running");
  try {
    const id = await spawnBackend(request);
    taskRunning.set(true);
    currentChildId.set(id);
  } catch (err) {
    lastTaskStatus.set("error");
    appendRaw("[error] " + String(err));
  }
}

export async function stopRun(): Promise<void> {
  const id = get(currentChildId);
  if (id == null) return;
  await killBackend(id);
  taskRunning.set(false);
  currentChildId.set(null);
  lastTaskStatus.set("cancelled");
  addToast("info", "Run cancelled");
}
