<script lang="ts">
  import { onMount } from "svelte";

  import { bootRevision } from "../bridge/bridge";
  import {
    backendPaths,
    bulkInstalling,
    mirrorMode,
    resourceDetails,
    resourceDir,
    resourceErrors,
    resourceLogs,
    resourceProgress,
    resourceReady,
    resourceStatuses,
    resourceTasks,
    setMirrorMode,
    setResourceDir,
    type ResourceProgress,
  } from "../lib/appState";
  import {
    chooseDirectory,
    chooseZipFile,
    getBackendPaths,
  } from "../lib/backend";
  import { t } from "../lib/i18n";
  import {
    bootstrapPythonRuntime,
    cancelAllDownloads,
    cancelResourceDownload,
    importOfflineBundle,
    installAllResources,
    installResource,
    refreshResourceReadiness,
    uninstallPythonRuntime,
    uninstallResource,
    verifyResources,
  } from "../lib/resources";
  import { startListening } from "../lib/taskEvents";
  import { addToast } from "../lib/ui";

  interface ResourceItem {
    id: string;
    key: string;
    installable: boolean;
  }

  interface ResourceGroup {
    groupKey: string;
    items: ResourceItem[];
  }

  const groups: ResourceGroup[] = [
    {
      groupKey: "resources.group.runtime",
      items: [{ id: "python", key: "resources.item.python", installable: true }],
    },
    {
      groupKey: "resources.group.models",
      items: [
        { id: "udpipe_model", key: "resources.item.udpipe", installable: true },
        { id: "stanza_model", key: "resources.item.stanza", installable: true },
      ],
    },
    {
      groupKey: "resources.group.modelsZh",
      items: [
        { id: "udpipe_model_zh", key: "resources.item.udpipeZh", installable: true },
        { id: "stanza_model_zh", key: "resources.item.stanzaZh", installable: true },
      ],
    },
    {
      groupKey: "resources.group.neosca",
      items: [
        { id: "jre", key: "resources.item.jre", installable: true },
        { id: "stanford_parser", key: "resources.item.parser", installable: true },
        { id: "stanford_tregex", key: "resources.item.tregex", installable: true },
      ],
    },
  ];

  let loaded = $state(false);
  let detecting = $state(false);
  let showLogs = $state(false);

  function formatSpeed(bps: number): string {
    if (bps >= 1024 * 1024) return (bps / (1024 * 1024)).toFixed(1) + " MB/s";
    if (bps >= 1024) return (bps / 1024).toFixed(0) + " KB/s";
    return "";
  }

  function formatEta(seconds: number | null): string {
    if (seconds === null || seconds <= 0) return "";
    if (seconds < 60) return seconds + "s";
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return mins + "m " + secs + "s";
  }

  function formatProgress(value: ResourceProgress): string {
    const mb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);
    const percent =
      value.total > 0 ? Math.min(100, (value.done / value.total) * 100).toFixed(1) : "0.0";
    const parts = [`${mb(value.done)} / ${mb(value.total)} MB (${percent}%)`];
    const speed = formatSpeed(value.speedBps);
    if (speed) parts.push(speed);
    const eta = formatEta(value.etaSec);
    if (eta) parts.push($t("resources.eta", { time: eta }));
    return parts.join(" · ");
  }

  async function loadPaths(): Promise<void> {
    const dir = $resourceDir;
    backendPaths.set(await getBackendPaths(dir || undefined));
  }

  async function detect(): Promise<void> {
    detecting = true;
    await refreshResourceReadiness();
    detecting = false;
    loaded = true;
    addToast("success", "Detection finished", 3000);
  }

  async function init(): Promise<void> {
    await loadPaths();
    await detect();
  }

  onMount(() => {
    startListening();
    void init();
    const unsubscribe = bootRevision.subscribe((value) => {
      if (value > 0) void init();
    });
    return () => unsubscribe();
  });

  async function choosePath(): Promise<void> {
    const dir = await chooseDirectory();
    if (dir) {
      setResourceDir(dir);
      await loadPaths();
      await detect();
    }
  }

  async function resetPath(): Promise<void> {
    setResourceDir("");
    await loadPaths();
    await detect();
  }

  async function importOffline(): Promise<void> {
    const bundle = await chooseZipFile();
    if (bundle) {
      await importOfflineBundle(bundle);
      await detect();
    }
  }

  function statusFor(id: string): string {
    const live = $resourceStatuses[id];
    if (live && live !== "not_installed") return live;
    if (detecting) return $resourceReady[id] ? "ready" : "connecting";
    if ($bulkInstalling && !$resourceReady[id]) return "queued";
    return $resourceReady[id] ? "ready" : "not_installed";
  }

  function isBusy(status: string): boolean {
    return [
      "connecting",
      "downloading",
      "verifying",
      "extracting",
      "installing",
      "queued",
    ].includes(status);
  }

  function isFailed(status: string): boolean {
    return ["download_failed", "install_failed", "error"].includes(status);
  }

  function statusClass(status: string): string {
    if (status === "ready") return "status-ready";
    if (status === "queued") return "status-queued";
    if (isFailed(status)) return "status-error";
    if (isBusy(status)) return "status-active";
    return "neutral";
  }

  function anyTaskInFlight(): boolean {
    return (
      Object.keys($resourceTasks).length > 0 ||
      $bulkInstalling ||
      isBusy(statusFor("python"))
    );
  }

  async function handleAction(item: ResourceItem): Promise<void> {
    const current = statusFor(item.id);
    if (isBusy(current)) {
      await cancelResourceDownload(item.id);
      return;
    }
    if (current === "ready") {
      if (item.id === "python") {
        await uninstallPythonRuntime();
      } else {
        await uninstallResource(item.id);
      }
      return;
    }
    if (item.id === "python") {
      await bootstrapPythonRuntime();
    } else {
      await installResource(item.id);
    }
  }
</script>

<section class="page-section">
  <h2>{$t("resources.title")}</h2>
  <p class="muted">{$t("resources.description")}</p>

  <div class="card">
    <h3 class="card-title">{$t("resources.customPath")}</h3>
    <div class="path-row">
      <code class="path-value">{$resourceDir || $backendPaths?.default_data_dir || "—"}</code>
      <button type="button" class="button secondary" onclick={choosePath}>
        {$t("resources.choosePath")}
      </button>
      <button type="button" class="button secondary" onclick={resetPath}>
        {$t("resources.resetPath")}
      </button>
    </div>
    <p class="muted small">{$t("resources.pathHint")}</p>

    <div class="mirror-row">
      <span class="mirror-label">{$t("resources.mirrorSource")}</span>
      <div class="segmented">
        <button
          type="button"
          class="segment"
          class:active={$mirrorMode === "china"}
          disabled={anyTaskInFlight()}
          onclick={() => setMirrorMode("china")}
        >
          {$t("resources.mirrorChina")}
        </button>
        <button
          type="button"
          class="segment"
          class:active={$mirrorMode === "official"}
          disabled={anyTaskInFlight()}
          onclick={() => setMirrorMode("official")}
        >
          {$t("resources.mirrorOfficial")}
        </button>
      </div>
      <span class="muted small">{$t("resources.mirrorHint")}</span>
    </div>

    <div class="button-row">
      <button
        type="button"
        class="button primary"
        disabled={!loaded || (!$backendPaths?.venv_python && !$backendPaths?.uv) || anyTaskInFlight()}
        onclick={() => {
          void installAllResources();
        }}
      >
        {$t("resources.installAll")}
      </button>
      {#if anyTaskInFlight()}
        <button
          type="button"
          class="button danger"
          onclick={() => {
            void cancelAllDownloads();
          }}
        >
          {$t("resources.cancelAll")}
        </button>
      {/if}
      <button
        type="button"
        class="button"
        disabled={!loaded || !$backendPaths?.venv_python || anyTaskInFlight()}
        onclick={() => {
          void verifyResources();
        }}
      >
        {$t("resources.verify")}
      </button>
      <button
        type="button"
        class="button"
        disabled={!loaded || anyTaskInFlight()}
        onclick={importOffline}
      >
        {$t("resources.offlineImport")}
      </button>
      <button type="button" class="button" disabled={!loaded} onclick={detect}>
        {detecting ? $t("resources.detecting") : $t("resources.detect")}
      </button>
    </div>
  </div>

  {#each groups as group (group.groupKey)}
    <div class="card">
      <h3 class="card-title">{$t(group.groupKey)}</h3>
      {#each group.items as item (item.id)}
        {@const status = statusFor(item.id)}
        {@const prog = $resourceProgress[item.id]}
        {@const detail = $resourceDetails[item.id]}
        {@const errMsg = $resourceErrors[item.id]}
        <div class="resource-item">
          <div class="resource-head">
            <span class="resource-name">{$t(item.key)}</span>
            <span class="status-tag {statusClass(status)}">
              {$t("resources.status." + status)}
            </span>
            {#if item.installable}
              <button
                type="button"
                class="button small-button"
                class:danger={status === "ready" || isBusy(status)}
                disabled={detecting && status === "connecting"}
                onclick={() => handleAction(item)}
              >
                {#if isBusy(status)}
                  {$t("common.cancel")}
                {:else if status === "ready"}
                  {$t("resources.delete")}
                {:else if isFailed(status)}
                  {$t("resources.retry")}
                {:else}
                  {$t("resources.install")}
                {/if}
              </button>
            {/if}
          </div>

          {#if (prog && prog.total > 0) || (isBusy(status) && status !== "queued") || detail || errMsg}
            <div class="resource-sub">
              {#if prog && prog.total > 0}
                <div class="progress-track resource-progress">
                  <div
                    class="progress-fill"
                    style:width="{Math.min(100, Math.round((prog.done / prog.total) * 100))}%"
                  ></div>
                </div>
                <div class="resource-meta small muted">
                  <span>{formatProgress(prog)}</span>
                  {#if detail}
                    <span class="resource-detail">{detail}</span>
                  {/if}
                </div>
              {:else if isBusy(status) && status !== "queued"}
                <div class="progress-track resource-progress">
                  <div class="progress-fill indeterminate"></div>
                </div>
                {#if detail}
                  <div class="resource-meta small muted">
                    <span class="resource-detail">{detail}</span>
                  </div>
                {/if}
              {:else if detail && !errMsg}
                <div class="resource-meta small muted">
                  <span class="resource-detail">{detail}</span>
                </div>
              {/if}

              {#if errMsg}
                <p class="small error-text resource-error">{errMsg}</p>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/each}

  <div class="card">
    <div class="resource-log-header">
      <h3 class="card-title">
        {$t("resources.downloadLog")}
        {#if $resourceLogs.length > 0}
          <span class="muted small">({$resourceLogs.length})</span>
        {/if}
      </h3>
      <div class="button-row">
        {#if $resourceLogs.length > 0}
          <button
            type="button"
            class="button small-button secondary"
            onclick={() => resourceLogs.set([])}
          >
            {$t("console.clear")}
          </button>
        {/if}
        <button
          type="button"
          class="button small-button"
          onclick={() => {
            showLogs = !showLogs;
          }}
        >
          {showLogs ? $t("resources.hideLog") : $t("resources.showLog")}
        </button>
      </div>
    </div>
    {#if showLogs}
      <pre class="console-box resource-log-box">{$resourceLogs.length > 0
          ? $resourceLogs.join("\n")
          : $t("console.empty")}</pre>
    {/if}
  </div>
</section>
