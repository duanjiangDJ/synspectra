import { get } from "svelte/store";

import {
  backendPaths,
  bulkInstalling,
  cancelledChildIds,
  mirrorMode,
  pendingInstallAll,
  resourceChildIds,
  resourceDetails,
  resourceDir,
  resourceErrors,
  resourceProgress,
  resourceReady,
  resourceStatuses,
  resourceTasks,
} from "./appState";
import {
  bootstrapRuntime,
  cancelBootstrap,
  cleanupPartialDownloads,
  deleteResource,
  getBackendPaths,
  importOfflineBundleRpc,
  inspectResources,
  killBackend,
  spawnBackend,
  type SpawnRequest,
} from "./backend";
import { addToast } from "./ui";

function buildRequest(script: string, args: string[]): SpawnRequest {
  const paths = get(backendPaths);
  if (!paths?.venv_python || !paths.manifest) {
    throw new Error("Python runtime is not installed yet.");
  }
  const dataDir = get(resourceDir) || paths.data_dir;
  const mirror = get(mirrorMode);
  return {
    program: paths.venv_python,
    args: [
      script,
      "--data-dir",
      dataDir,
      "--manifest",
      paths.manifest,
      "--log-format",
      "jsonl",
      "--mirror",
      mirror,
      ...args,
    ],
    env: { ...(paths.env ?? {}), PYTHONUTF8: "1" },
  };
}

/** Tracks a spawned resource child so the UI can react when it exits. */
export async function trackResourceChild(
  label: string,
  request: SpawnRequest,
  resourceId?: string,
): Promise<number> {
  const childId = await spawnBackend(request);
  resourceTasks.update((items) => ({ ...items, [childId]: label }));
  if (resourceId) {
    resourceChildIds.update((items) => ({ ...items, [resourceId]: childId }));
  }
  return childId;
}

function markStatus(id: string, status: string): void {
  resourceStatuses.update((items) => ({ ...items, [id]: status }));
}

export async function installResource(resourceId: string): Promise<void> {
  const paths = get(backendPaths);
  if (!paths?.venv_python || !paths.resource_manager || !paths.manifest) return;
  // Synchronous status so the button disables immediately (double-click safe).
  markStatus(resourceId, "connecting");
  await trackResourceChild(
    "Install " + resourceId,
    buildRequest(paths.resource_manager, ["install", resourceId]),
    resourceId,
  );
}

const BUSY_STATUSES = new Set([
  "connecting",
  "downloading",
  "verifying",
  "extracting",
  "installing",
  "queued",
]);

export async function cancelResourceDownload(resourceId: string): Promise<void> {
  const dataDir = get(resourceDir) || get(backendPaths)?.data_dir;
  if (resourceId === "python") {
    await cancelBootstrap();
    markStatus("python", "not_installed");
    clearBulkState();
    await cleanupPartialDownloads(dataDir || undefined).catch(() => {});
    await refreshResourceReadiness();
    addToast("info", "Download cancelled");
    return;
  }
  const childMap = get(resourceChildIds);
  const childId = childMap[resourceId];
  if (childId !== undefined) {
    cancelledChildIds.add(childId);
    await killBackend(childId);
    resourceTasks.update((items) => {
      const next = { ...items };
      delete next[childId];
      return next;
    });
    resourceChildIds.update((items) => {
      const next = { ...items };
      delete next[resourceId];
      return next;
    });
  } else {
    await cancelAllDownloads();
    return;
  }
  await cleanupPartialDownloads(dataDir || undefined).catch(() => {});
  markStatus(resourceId, "not_installed");
  resourceDetails.update((items) => {
    const next = { ...items };
    delete next[resourceId];
    return next;
  });
  resourceProgress.update((items) => {
    const next = { ...items };
    delete next[resourceId];
    return next;
  });
  await refreshResourceReadiness();
  addToast("info", "Download cancelled");
}

export async function cancelAllDownloads(): Promise<void> {
  const dataDir = get(resourceDir) || get(backendPaths)?.data_dir;
  await cancelBootstrap().catch(() => false);
  const tasks = get(resourceTasks);
  for (const childId of Object.keys(tasks).map(Number)) {
    cancelledChildIds.add(childId);
    await killBackend(childId).catch(() => {});
  }
  resourceTasks.set({});
  resourceChildIds.set({});
  clearBulkState();
  await cleanupPartialDownloads(dataDir || undefined).catch(() => {});
  resourceStatuses.update((items) => {
    const next = { ...items };
    for (const [id, status] of Object.entries(next)) {
      if (BUSY_STATUSES.has(status)) next[id] = "not_installed";
    }
    return next;
  });
  resourceDetails.set({});
  resourceProgress.set({});
  await refreshResourceReadiness();
  addToast("info", "Download cancelled");
}

/** Resets every bulk-install marker so the UI can never stay locked. */
export function clearBulkState(): void {
  bulkInstalling.set(false);
  pendingInstallAll.set(false);
  resourceStatuses.update((items) => {
    const next = { ...items };
    for (const key of Object.keys(next)) {
      if (next[key] === "queued") delete next[key];
    }
    return next;
  });
}

export async function installAllResources(): Promise<void> {
  const paths = get(backendPaths);
  if (!paths?.resource_manager || !paths.manifest) return;
  const ready = get(resourceReady);

  // Everything not installed yet shows "queued" so the user sees the full
  // plan; items become live once their own events arrive.
  bulkInstalling.set(true);
  for (const id of [
    "udpipe_model",
    "udpipe_model_zh",
    "stanza_model",
    "stanza_model_zh",
    "jre",
    "stanford_parser",
    "stanford_tregex",
  ]) {
    if (!ready[id]) markStatus(id, "queued");
  }

  // The managed Python runtime is bootstrapped by the shell (uv), not by
  // resource_manager. Bootstrap first; the python ready event automatically
  // continues with the resource_manager install-all.
  if (!ready.python || !paths.venv_python) {
    if (paths.uv && paths.requirements_lock) {
      pendingInstallAll.set(true);
      await bootstrapPythonRuntime();
      return;
    }
    clearBulkState();
    addToast("error", "uv is not available; cannot bootstrap the Python runtime.", 8000);
    return;
  }

  try {
    await trackResourceChild(
      "Install all",
      buildRequest(paths.resource_manager, ["install", "all"]),
    );
  } catch (err) {
    // Do not leave the UI stuck in a bulk-installing state.
    clearBulkState();
    addToast("error", "Install all failed: " + String(err), 8000);
  }
}

export async function verifyResources(): Promise<void> {
  const paths = get(backendPaths);
  if (!paths?.venv_python || !paths.resource_manager || !paths.manifest) return;
  await trackResourceChild(
    "Verify",
    buildRequest(paths.resource_manager, ["verify", "all"]),
  );
}

export async function importOfflineBundle(bundlePath: string): Promise<void> {
  const dataDir = get(resourceDir) || get(backendPaths)?.data_dir || undefined;
  addToast("info", "Importing offline bundle…", 4000);
  try {
    const result = await importOfflineBundleRpc(bundlePath, dataDir);
    resourceReady.set(result.inspection.ready);
    const freshPaths = await getBackendPaths(dataDir);
    backendPaths.set(freshPaths);
    addToast(
      "success",
      `Offline import completed (${result.imported.join(", ")})`,
      5000,
    );
  } catch (err) {
    addToast("error", "Offline import failed: " + String(err).slice(0, 260), 8000);
  }
}

export async function uninstallResource(resourceId: string): Promise<void> {
  const dataDir = get(resourceDir) || get(backendPaths)?.data_dir || undefined;
  markStatus(resourceId, "installing");
  try {
    const inspection = await deleteResource(resourceId, dataDir);
    resourceReady.set(inspection.ready);
    resourceStatuses.update((items) => {
      const next = { ...items };
      delete next[resourceId];
      return next;
    });
    resourceDetails.update((items) => {
      const next = { ...items };
      delete next[resourceId];
      return next;
    });
    resourceErrors.update((items) => {
      const next = { ...items };
      delete next[resourceId];
      return next;
    });
    resourceProgress.update((items) => {
      const next = { ...items };
      delete next[resourceId];
      return next;
    });
    const freshPaths = await getBackendPaths(dataDir);
    backendPaths.set(freshPaths);
    addToast("success", resourceId + " uninstalled", 3000);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    resourceErrors.update((items) => ({ ...items, [resourceId]: detail }));
    markStatus(resourceId, "error");
    addToast("error", "Uninstall failed: " + detail.slice(0, 240), 8000);
    await refreshResourceReadiness();
  }
}

export async function uninstallPythonRuntime(): Promise<void> {
  await uninstallResource("python");
}

export async function bootstrapPythonRuntime(): Promise<void> {
  const paths = get(backendPaths);
  if (!paths?.uv || !paths.requirements_lock) {
    markStatus("python", "error");
    addToast("error", "uv is not available; cannot bootstrap the Python runtime.", 8000);
    return;
  }
  markStatus("python", "installing");
  const dataDir = get(resourceDir) || paths.data_dir;
  try {
    const next = await getBackendPaths(dataDir);
    backendPaths.set(next);
    await bootstrapRuntime(
      next.uv!,
      paths.requirements_lock,
      "3.11",
      dataDir,
      get(mirrorMode),
    );
  } catch (err) {
    markStatus("python", "error");
    addToast("error", "Python runtime bootstrap failed: " + String(err), 8000);
  }
}

/**
 * Detect which resources are genuinely complete and publish them to the
 * resourceReady store via the desktop carrier's inspect_resources RPC.
 */
export async function refreshResourceReadiness(): Promise<void> {
  const paths = get(backendPaths);
  const dataDir = get(resourceDir) || paths?.data_dir || undefined;
  try {
    const inspection = await inspectResources(dataDir);
    resourceReady.set(inspection.ready);
    // Never leave a stale "ready" status badge when disk inspection says not ready.
    resourceStatuses.update((items) => {
      const next = { ...items };
      for (const [id, status] of Object.entries(next)) {
        if (status === "ready" && !inspection.ready[id]) {
          delete next[id];
        }
      }
      return next;
    });
  } catch {
    resourceReady.set({});
  }
}

/** Resource ids required by each metric method. */
export const METHOD_RESOURCE_DEPS: Record<string, string[]> = {
  custom: ["python", "stanza_model"],
  leo: ["python", "udpipe_model"],
  quansyn: ["python", "stanza_model"],
  neosca: ["python", "jre", "stanford_parser", "stanford_tregex"],
};

/** Maps the language-neutral model ids to the per-language resource ids. */
const LANGUAGE_MODEL_RESOURCES: Record<string, Record<string, string>> = {
  en: { stanza_model: "stanza_model", udpipe_model: "udpipe_model" },
  zh: { stanza_model: "stanza_model_zh", udpipe_model: "udpipe_model_zh" },
};

export function methodResourceDeps(method: string, language = "en"): string[] {
  const mapping = LANGUAGE_MODEL_RESOURCES[language] ?? LANGUAGE_MODEL_RESOURCES.en;
  return (METHOD_RESOURCE_DEPS[method] ?? []).map((id) => mapping[id] ?? id);
}

export function isMethodReady(
  method: string,
  ready: Record<string, boolean>,
  languages: string[] = ["en"],
): boolean {
  return languages.every((language) =>
    methodResourceDeps(method, language).every((id) => ready[id] === true),
  );
}
