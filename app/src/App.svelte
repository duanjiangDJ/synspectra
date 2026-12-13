<script lang="ts">
  import { onMount } from "svelte";

  import ConfirmDialog from "./components/ConfirmDialog.svelte";
  import TabBar from "./components/TabBar.svelte";
  import Toasts from "./components/Toasts.svelte";
  import { activeTab, updateState } from "./lib/appState";
  import { t } from "./lib/i18n";
  import {
    applyAppUpdate,
    cancelAppUpdateDownload,
    dismissUpdateBanner,
    runUpdateCheck,
    startAppUpdateDownload,
  } from "./lib/updater";
  import About from "./pages/About.svelte";
  import Config from "./pages/Config.svelte";
  import Resources from "./pages/Resources.svelte";
  import Results from "./pages/Results.svelte";
  import Run from "./pages/Run.svelte";
  import Workspace from "./pages/Workspace.svelte";
  import { startListening } from "./lib/taskEvents";

  const tabs = [
    { id: "workspace", labelKey: "nav.workspace" },
    { id: "config", labelKey: "nav.config" },
    { id: "run", labelKey: "nav.run" },
    { id: "resources", labelKey: "nav.resources" },
    { id: "results", labelKey: "nav.results" },
    { id: "about", labelKey: "nav.about" },
  ];

  function selectTab(id: string): void {
    activeTab.set(id);
  }

  function formatUpdateProgress(): string {
    const u = $updateState;
    const mb = (b: number) => (b / (1024 * 1024)).toFixed(1);
    const pct = u.total > 0 ? Math.min(100, (u.done / u.total) * 100).toFixed(0) : "0";
    const speed =
      u.speedBps >= 1024 * 1024
        ? ` · ${(u.speedBps / (1024 * 1024)).toFixed(1)} MB/s`
        : u.speedBps >= 1024
          ? ` · ${(u.speedBps / 1024).toFixed(0)} KB/s`
          : "";
    return `${mb(u.done)} / ${mb(u.total)} MB (${pct}%)${speed}`;
  }

  onMount(() => {
    startListening();
    // Non-blocking background update check 3s after launch.
    const timer = setTimeout(() => {
      void runUpdateCheck(true);
    }, 3000);
    return () => clearTimeout(timer);
  });
</script>

<div class="app-shell">
  <header class="titlebar">
    <span class="titlebar-brand" aria-label="SynSpectra">SynSpectra</span>
    <TabBar {tabs} active={$activeTab} onSelect={selectTab} />
  </header>

  {#if $updateState.info?.hasUpdate && !$updateState.dismissed}
    <div class="update-banner">
      <div class="update-banner-main">
        <strong>
          {$t("update.availableBanner", { version: "v" + $updateState.info.latestVersion })}
        </strong>
        {#if $updateState.status === "downloading"}
          <span class="small muted">{formatUpdateProgress()}</span>
          {#if $updateState.detail}
            <span class="small muted">({$updateState.detail})</span>
          {/if}
        {:else if $updateState.status === "downloaded"}
          <span class="small">{$t("update.readyToInstall")}</span>
        {:else if $updateState.status === "error" && $updateState.detail}
          <span class="small error-text">{$updateState.detail}</span>
        {/if}
      </div>
      <div class="update-banner-actions">
        {#if $updateState.status === "downloading"}
          <button type="button" class="button small-button danger" onclick={cancelAppUpdateDownload}>
            {$t("common.cancel")}
          </button>
        {:else if $updateState.status === "downloaded"}
          <button type="button" class="button small-button primary" onclick={applyAppUpdate}>
            {$t("update.installNow")}
          </button>
        {:else}
          <button type="button" class="button small-button primary" onclick={startAppUpdateDownload}>
            {$t("update.downloadNow")}
          </button>
        {/if}
        <button type="button" class="button small-button secondary" onclick={() => selectTab("about")}>
          {$t("update.viewNotes")}
        </button>
        <button type="button" class="button small-button secondary" onclick={dismissUpdateBanner}>
          {$t("update.later")}
        </button>
      </div>
    </div>
  {/if}

  <main class="page">
    {#if $activeTab === "workspace"}
      <Workspace />
    {:else if $activeTab === "config"}
      <Config />
    {:else if $activeTab === "run"}
      <Run />
    {:else if $activeTab === "resources"}
      <Resources />
    {:else if $activeTab === "results"}
      <Results />
    {:else}
      <About />
    {/if}
  </main>
  <Toasts />
  <ConfirmDialog />
</div>
