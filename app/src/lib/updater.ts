import { get } from "svelte/store";

import { backendPaths, mirrorMode, resourceDir, updateState } from "./appState";
import {
  cancelUpdate,
  checkUpdate,
  downloadUpdate,
  installUpdate,
} from "./backend";
import { addToast } from "./ui";

export async function runUpdateCheck(silent = false): Promise<void> {
  updateState.update((cur) => ({ ...cur, checking: true, detail: "" }));
  try {
    const info = await checkUpdate();
    updateState.update((cur) => ({
      ...cur,
      checking: false,
      info,
      status: info.hasUpdate ? "available" : "up_to_date",
      dismissed: info.hasUpdate ? false : cur.dismissed,
    }));
    if (!silent) {
      if (info.hasUpdate) {
        addToast("info", `New version v${info.latestVersion} available`, 5000);
      } else {
        addToast("success", `Already on latest version (v${info.currentVersion})`, 3000);
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    updateState.update((cur) => ({
      ...cur,
      checking: false,
      status: silent ? cur.status : "error",
      detail: silent ? cur.detail : detail,
    }));
    if (!silent) {
      addToast("error", "Update check failed: " + detail.slice(0, 200), 6000);
    }
  }
}

export async function startAppUpdateDownload(): Promise<void> {
  const state = get(updateState);
  const info = state.info;
  if (!info?.downloadUrl || !info.assetName) {
    addToast("error", "No installer asset found for this platform.", 6000);
    return;
  }
  const dataDir = get(resourceDir) || get(backendPaths)?.data_dir || undefined;
  updateState.update((cur) => ({
    ...cur,
    status: "downloading",
    done: 0,
    total: info.assetSize,
    speedBps: 0,
    detail: "",
  }));
  await downloadUpdate({
    downloadUrl: info.downloadUrl,
    assetName: info.assetName,
    assetSize: info.assetSize,
    dataDir,
    mirror: get(mirrorMode),
  });
}

export async function cancelAppUpdateDownload(): Promise<void> {
  await cancelUpdate();
}

export async function applyAppUpdate(): Promise<void> {
  const state = get(updateState);
  if (!state.filePath) return;
  try {
    await installUpdate(state.filePath);
  } catch (err) {
    addToast("error", "Failed to launch installer: " + String(err), 8000);
  }
}

export function dismissUpdateBanner(): void {
  updateState.update((cur) => ({ ...cur, dismissed: true }));
}
