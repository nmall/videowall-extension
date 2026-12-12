const api = globalThis.browser ?? globalThis.chrome;

const params = new URLSearchParams(location.search);
const controllerWindowId = params.get("controllerWindowId")
  ? parseInt(params.get("controllerWindowId"), 10)
  : null;

const FILTER_STORAGE_KEY = "videowall.tabPickerFilter";

let myTabId = null;
let panes = [
  { id: 0, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0 },
  { id: 1, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0 },
  { id: 2, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0 },
  { id: 3, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0 },
  { id: 4, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0 },
  { id: 5, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0 }
];

let promoteTargets = [0, 1, 2];
let activePickerPaneIndex = null;
let dragSourceIndex = null;
let cachedPickerTabs = [];
let tabFilterQuery = "";

const gridContainer = document.getElementById("grid-container");
const layoutSelect = document.getElementById("layout-preset");
const reflowToggle = document.getElementById("reflow-toggle");
const modal = document.getElementById("tab-picker-modal");
const tabFilterInput = document.getElementById("tab-filter-input");
const addAllTabsBtn = document.getElementById("btn-add-all-tabs");

function makeEmptyPane(id) {
  return { id, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0 };
}

function loadSavedFilter() {
  try {
    tabFilterQuery = localStorage.getItem(FILTER_STORAGE_KEY) || "";
  } catch (_) {
    tabFilterQuery = "";
  }
  if (tabFilterInput) {
    tabFilterInput.value = tabFilterQuery;
  }
  return tabFilterQuery;
}

function saveFilter(query) {
  tabFilterQuery = query;
  try {
    localStorage.setItem(FILTER_STORAGE_KEY, query);
  } catch (_) {}
}

function getCandidatePickerTabs(paneIndex = activePickerPaneIndex) {
  const idx = typeof paneIndex === "number" && paneIndex >= 0 ? paneIndex : 0;
  const currentPaneTabId = panes[idx]?.tabId ?? null;
  const selectedTabIds = new Set(
    panes
      .map((p, i) => (i === idx ? null : p.tabId))
      .filter((id) => id != null)
  );

  const baseTabs = (cachedPickerTabs || []).filter(
    (t) => t.tabId !== myTabId && (!selectedTabIds.has(t.tabId) || t.tabId === currentPaneTabId)
  );

  const q = tabFilterQuery.trim().toLowerCase();
  if (!q) return baseTabs;

  return baseTabs.filter((t) => {
    const title = (t.title || "").toLowerCase();
    const url = (t.url || "").toLowerCase();
    return title.includes(q) || url.includes(q);
  });
}

async function init() {
  const selfTab = await api.tabs.getCurrent?.();
  myTabId = selfTab?.id ?? null;

  if (reflowToggle) {
    reflowToggle.checked = false;
  }

  loadSavedFilter();

  api.runtime.sendMessage({ type: "REGISTER_CONTROLLER_TAB" }).catch(() => {});
  api.runtime.onMessage.addListener(handleControllerMessages);

  updatePromoteDropdowns();
  renderGrid();
  bindGlobalEvents();
  await notifyActiveLayoutTabs();
  await flushPendingCommands();
}

async function applyAddTabCommand(msg) {
  const tab = msg?.tab;
  if (tab?.tabId == null || tab.tabId === myTabId) return;

  const existingIdx = panes.findIndex((p) => p.tabId === tab.tabId && p.tabId != null);
  const hasRequestedPane = typeof msg.targetPaneIndex === "number" && msg.targetPaneIndex >= 0;
  let idx = hasRequestedPane
    ? msg.targetPaneIndex
    : (existingIdx >= 0 ? existingIdx : panes.findIndex((p) => p.tabId == null));

  if (idx < 0) {
    idx = panes.length;
    panes.push(makeEmptyPane(idx));
    updatePromoteDropdowns();
  }

  if (existingIdx >= 0 && existingIdx !== idx) {
    panes[existingIdx] = makeEmptyPane(existingIdx);
  }

  const previousTabId = panes[idx].tabId;
  const wasSameTab = previousTabId === tab.tabId;
  const slotWindowId = panes[idx].windowId ?? (idx === 0 ? (tab.windowId ?? null) : null);

  panes[idx] = {
    id: idx,
    tabId: tab.tabId,
    windowId: slotWindowId,
    title: tab.title || `Tab #${tab.tabId}`,
    url: tab.url || "",
    muted: true,
    volume: 0
  };

  renderGrid();
  if (previousTabId && !wasSameTab) {
    await api.runtime.sendMessage({ type: "UNMAXIMIZE_TAB", tabId: previousTabId }).catch(() => {});
  }
  await syncTileWindows({
    addedTabIds: wasSameTab ? [] : [tab.tabId],
    raisePaneWindows: true
  });
}

async function flushPendingCommands() {
  const res = await api.runtime.sendMessage({ type: "GET_PENDING_COMMANDS" }).catch(() => null);
  const commands = Array.isArray(res?.commands) ? res.commands : [];
  for (const cmd of commands) {
    if (cmd.type === "ADD_TAB_TO_LAYOUT") {
      await applyAddTabCommand(cmd);
    } else if (cmd.type === "LAYOUT_WINDOW_CLOSED") {
      handleControllerMessages(cmd);
    }
  }
}

function handleControllerMessages(msg) {
  if (msg.type === "PROMOTE_FROM_WINDOW") {
    const srcIdx = msg.sourceTabId != null
      ? panes.findIndex((p) => p.tabId === msg.sourceTabId)
      : msg.sourcePaneIndex;
    const dstIdx = msg.targetPaneIndex;
    if (srcIdx >= 0 && dstIdx >= 0 && srcIdx < panes.length && dstIdx < panes.length && srcIdx !== dstIdx) {
      swapPanes(srcIdx, dstIdx, dstIdx);
    }
  } else if (msg.type === "WINDOW_AUDIO_CHANGED") {
    const idx = msg.sourceTabId != null
      ? panes.findIndex((p) => p.tabId === msg.sourceTabId)
      : msg.paneIndex;
    if (idx >= 0 && panes[idx]) {
      panes[idx].muted = Boolean(msg.muted);
      if (typeof msg.volume === "number") {
        panes[idx].volume = msg.volume;
      }
      renderGrid();
    }
  } else if (msg.type === "TILE_WINDOWS_FROM_WINDOW") {
    syncTileWindows({ forceRefreshWindows: true });
  } else if (msg.type === "ADD_TAB_TO_LAYOUT") {
    applyAddTabCommand(msg);
  } else if (msg.type === "LAYOUT_WINDOW_CLOSED") {
    const paneIndex = panes.findIndex((pane) =>
      pane.windowId === msg.windowId && (msg.tabId == null || pane.tabId === msg.tabId)
    );
    if (paneIndex >= 0) {
      panes[paneIndex] = makeEmptyPane(paneIndex);
      renderGrid();
      void (async () => {
        await notifyActiveLayoutTabs();
        await syncTileWindows({ forceRefreshWindows: true, raisePaneWindows: true });
      })();
    }
  } else if (msg.type === "FLUSH_PENDING_COMMANDS" || msg.type === "CONTROLLER_TAB_READY") {
    flushPendingCommands();
  } else if (msg.type === "GET_LAYOUT_STATE") {
    return Promise.resolve({
      paneCount: panes.length,
      occupiedPanes: panes.map((p, idx) => (p.tabId != null ? idx : null)).filter((x) => x != null)
    });
  }
}

function updatePromoteDropdowns() {
  [1, 2, 3].forEach((btnNum, idx) => {
    const select = document.getElementById(`promote-target-${btnNum}`);
    select.innerHTML = "";
    panes.forEach((_, paneIdx) => {
      const opt = document.createElement("option");
      opt.value = paneIdx;
      opt.textContent = `Pane ${paneIdx + 1}`;
      if (promoteTargets[idx] === paneIdx) opt.selected = true;
      select.appendChild(opt);
    });
    select.onchange = async (e) => {
      promoteTargets[idx] = parseInt(e.target.value, 10);
      renderGrid();
      await syncTileWindows();
    };
  });
}

async function notifyActiveLayoutTabs() {
  const activeTabIds = panes.map((p) => p.tabId).filter(Boolean);
  await api.runtime.sendMessage({
    type: "SYNC_ACTIVE_LAYOUT",
    activeTabIds
  }).catch(() => {});
}

async function syncTileWindows({ focusTabId = null, addedTabIds = [], forceRefreshWindows = false, raisePaneWindows = false } = {}) {
  const slots = panes.map((p, paneIndex) => ({
    paneIndex,
    tabId: p.tabId,
    windowId: p.windowId,
    overlay: {
      paneIndex,
      promoteTargets,
      paneCount: panes.length,
      muted: Boolean(p.muted),
      volume: typeof p.volume === "number" ? p.volume : (p.muted ? 0 : 1)
    }
  }));

  const res = await api.runtime.sendMessage({
    type: "TILE_PANES",
    controllerWindowId,
    devicePixelRatio: window.devicePixelRatio,
    layout: layoutSelect.value,
    reflow: Boolean(reflowToggle?.checked),
    totalPanes: panes.length,
    slots,
    focusTabId,
    addedTabIds,
    forceRefreshWindows,
    raisePaneWindows
  }).catch(() => null);

  if (res?.geometry) {
    const placementGeometry = {
      controllerScreen: {
        left: window.screen.availLeft,
        top: window.screen.availTop,
        width: window.screen.width,
        height: window.screen.height,
        availWidth: window.screen.availWidth,
        availHeight: window.screen.availHeight,
        devicePixelRatio: window.devicePixelRatio
      },
      ...res.geometry
    };
    console.info(`[VideoWall] placement geometry\n${JSON.stringify(placementGeometry, null, 2)}`);
  }

  if (Array.isArray(res?.slots)) {
    for (const s of res.slots) {
      if (panes[s.paneIndex]) {
        panes[s.paneIndex].windowId = s.windowId;
      }
    }
    renderGrid();
  }
}

async function swapPanes(idxA, idxB, focusTargetIdx = null) {
  const fields = ["tabId", "title", "url", "muted", "volume"];
  if (!panes[idxA].tabId || !panes[idxB].tabId) {
    fields.push("windowId");
  }
  for (const key of fields) {
    const tmp = panes[idxA][key];
    panes[idxA][key] = panes[idxB][key];
    panes[idxB][key] = tmp;
  }
  renderGrid();

  const focusTabId = focusTargetIdx != null ? panes[focusTargetIdx]?.tabId : null;
  await syncTileWindows({ focusTabId, forceRefreshWindows: true });
}

function renderGrid() {
  gridContainer.innerHTML = "";

  panes.forEach((pane, index) => {
    const paneEl = document.createElement("div");
    paneEl.className = "pane";
    paneEl.dataset.index = index;

    paneEl.addEventListener("dragover", (e) => {
      e.preventDefault();
      paneEl.classList.add("drag-over");
    });
    paneEl.addEventListener("dragleave", () => paneEl.classList.remove("drag-over"));
    paneEl.addEventListener("drop", (e) => {
      e.preventDefault();
      paneEl.classList.remove("drag-over");
      if (dragSourceIndex !== null && dragSourceIndex !== index) {
        swapPanes(dragSourceIndex, index);
      }
    });

    const header = document.createElement("div");
    header.className = "pane-header";

    const badge = document.createElement("span");
    badge.className = "pane-badge";
    badge.textContent = `Pane ${index + 1}`;
    badge.title = "Drag onto another pane to swap windows";
    badge.draggable = true;
    badge.addEventListener("dragstart", () => { dragSourceIndex = index; });

    const actions = document.createElement("div");
    actions.className = "overlay-actions";

    promoteTargets.forEach((targetIdx) => {
      if (targetIdx < panes.length && targetIdx !== index) {
        const pBtn = document.createElement("button");
        pBtn.className = "btn-promote";
        pBtn.textContent = `⇄ P${targetIdx + 1}`;
        pBtn.title = `Promote & Swap with Pane ${targetIdx + 1} and Focus`;
        pBtn.onclick = () => swapPanes(index, targetIdx, targetIdx);
        actions.appendChild(pBtn);
      }
    });

    const pickBtn = document.createElement("button");
    pickBtn.textContent = "📺 Tab";
    pickBtn.title = "Assign Video Tab";
    pickBtn.onclick = () => openTabPicker(index);

    const reloadBtn = document.createElement("button");
    reloadBtn.textContent = "🔄";
    reloadBtn.title = "Reload Video Tab";
    reloadBtn.onclick = () => {
      if (!pane.tabId) return;
      api.runtime.sendMessage({ type: "RELOAD_TAB", tabId: pane.tabId }).catch(() => {});
    };

    const removeFromLayoutBtn = document.createElement("button");
    removeFromLayoutBtn.textContent = "✕";
    removeFromLayoutBtn.title = "Remove from Layout (Keep Window Open)";
    removeFromLayoutBtn.onclick = async () => {
      const removedTabId = pane.tabId;
      panes[index] = makeEmptyPane(index);
      renderGrid();
      if (removedTabId) {
        await api.runtime.sendMessage({ type: "UNMAXIMIZE_TAB", tabId: removedTabId }).catch(() => {});
      }
      await notifyActiveLayoutTabs();
      await syncTileWindows({ raisePaneWindows: true });
    };

    actions.append(pickBtn, reloadBtn, removeFromLayoutBtn);
    header.append(badge, actions);
    paneEl.appendChild(header);

    const body = document.createElement("div");
    body.className = "pane-body";

    if (pane.tabId) {
      const titleEl = document.createElement("div");
      titleEl.className = "pane-title";
      titleEl.textContent = pane.title || `Tab #${pane.tabId}`;

      const metaEl = document.createElement("div");
      metaEl.className = "pane-meta";
      const volPct = Math.round((pane.muted ? 0 : (pane.volume ?? 1)) * 100);
      metaEl.textContent = `Tab #${pane.tabId}${pane.windowId ? ` • Window #${pane.windowId}` : ""} • ${pane.muted ? "Muted" : `${volPct}%`}`;

      const focusBtn = document.createElement("button");
      focusBtn.className = "btn-focus";
      focusBtn.textContent = "🪟 Focus Window";
      focusBtn.onclick = () => {
        api.runtime.sendMessage({
          type: "FOCUS_TAB_WINDOW",
          tabId: pane.tabId
        }).catch(() => {});
      };

      body.append(titleEl, metaEl, focusBtn);
    } else {
      const emptyBtn = document.createElement("button");
      emptyBtn.className = "empty-state-btn";
      emptyBtn.textContent = `+ Assign Video Tab to Pane ${index + 1}`;
      emptyBtn.onclick = () => openTabPicker(index);
      body.appendChild(emptyBtn);
    }

    paneEl.appendChild(body);
    gridContainer.appendChild(paneEl);
  });
}

async function assignTabToPane(paneIndex, tab, { shouldTile = true } = {}) {
  if (activePickerPaneIndex == null && paneIndex == null) return false;
  const idx = paneIndex ?? activePickerPaneIndex;
  if (idx == null || idx < 0) return false;

  while (panes.length <= idx) {
    panes.push(makeEmptyPane(panes.length));
  }

  const targetPane = panes[idx];
  const previousTabId = targetPane.tabId;
  const wasSameTab = previousTabId === tab.tabId;
  const slotWindowId = targetPane.windowId ?? (idx === 0 ? (tab.windowId ?? null) : null);

  targetPane.tabId = tab.tabId;
  targetPane.windowId = slotWindowId;
  targetPane.title = tab.title || `Tab #${tab.tabId}`;
  targetPane.url = tab.url || "";
  targetPane.muted = true;
  targetPane.volume = 0;

  if (previousTabId && !wasSameTab) {
    await api.runtime.sendMessage({ type: "UNMAXIMIZE_TAB", tabId: previousTabId }).catch(() => {});
  }

  if (shouldTile) {
    renderGrid();
    await syncTileWindows({
      addedTabIds: wasSameTab ? [] : [tab.tabId],
      raisePaneWindows: true
    });
  }
  return !wasSameTab;
}

async function handleAddAllFilteredTabs() {
  const paneIdx = activePickerPaneIndex ?? 0;
  const currentPaneTabId = panes[paneIdx]?.tabId ?? null;
  const matches = getCandidatePickerTabs(paneIdx).filter((t) => t.tabId !== currentPaneTabId);
  if (!matches.length) return;

  if (addAllTabsBtn) addAllTabsBtn.disabled = true;

  let paneCountChanged = false;
  const addedTabIds = [];

  try {
    let nextEmptyIdx = panes.findIndex((p, i) => i >= paneIdx && p.tabId == null);
    if (nextEmptyIdx < 0) {
      nextEmptyIdx = panes.findIndex((p) => p.tabId == null);
    }

    for (const tab of matches) {
      if (nextEmptyIdx < 0) {
        nextEmptyIdx = panes.length;
        panes.push(makeEmptyPane(nextEmptyIdx));
        paneCountChanged = true;
      }

      const added = await assignTabToPane(nextEmptyIdx, tab, { shouldTile: false });
      if (added) {
        addedTabIds.push(tab.tabId);
      }

      nextEmptyIdx = panes.findIndex((p, i) => i > nextEmptyIdx && p.tabId == null);
      if (nextEmptyIdx < 0) {
        nextEmptyIdx = panes.findIndex((p) => p.tabId == null);
      }
    }

    if (paneCountChanged) {
      updatePromoteDropdowns();
    }

    if (modal.open) {
      modal.close();
    }

    renderGrid();

    if (addedTabIds.length > 0) {
      await syncTileWindows({ addedTabIds, raisePaneWindows: true });
    }
  } finally {
    if (addAllTabsBtn) addAllTabsBtn.disabled = false;
  }
}

function renderTabPickerList(paneIndex) {
  const tabListEl = document.getElementById("tab-list");
  if (!tabListEl) return;

  tabListEl.innerHTML = "";
  const currentPaneTabId = panes[paneIndex]?.tabId ?? null;
  const filtered = getCandidatePickerTabs(paneIndex);
  const addAllCandidates = filtered.filter((t) => t.tabId !== currentPaneTabId);

  if (addAllTabsBtn) {
    addAllTabsBtn.disabled = addAllCandidates.length === 0;
    addAllTabsBtn.textContent = addAllCandidates.length > 0
      ? `Add All (${addAllCandidates.length})`
      : "Add All";
  }

  if (!filtered.length) {
    const msgEl = document.createElement("p");
    msgEl.style.padding = "10px";
    msgEl.style.color = "#a1a1aa";
    msgEl.textContent = tabFilterQuery.trim()
      ? "No matching video tabs for the current filter."
      : "No unassigned video tabs available. Open another video tab or unassign one from a pane.";
    tabListEl.appendChild(msgEl);
    return;
  }

  filtered.forEach((tab) => {
    const item = document.createElement("div");
    item.className = "tab-item";

    if (tab.favIconUrl) {
      const icon = document.createElement("img");
      icon.src = tab.favIconUrl;
      icon.alt = "";
      icon.addEventListener("error", () => {
        icon.style.display = "none";
      });
      item.appendChild(icon);
    }

    const meta = document.createElement("div");
    const titleEl = document.createElement("div");
    titleEl.style.fontWeight = "600";
    titleEl.textContent = tab.title;

    const infoEl = document.createElement("div");
    infoEl.style.fontSize = "11px";
    infoEl.style.color = "#a1a1aa";
    infoEl.textContent = `Tab #${tab.tabId} • ${(tab.url || "").slice(0, 65)}`;

    meta.append(titleEl, infoEl);
    item.appendChild(meta);

    item.onclick = async () => {
      modal.close();
      await assignTabToPane(activePickerPaneIndex, tab, { shouldTile: true });
    };
    tabListEl.appendChild(item);
  });
}

async function openTabPicker(paneIndex) {
  activePickerPaneIndex = paneIndex;
  loadSavedFilter();
  const tabListEl = document.getElementById("tab-list");
  if (addAllTabsBtn) addAllTabsBtn.disabled = true;
  tabListEl.innerHTML = "Scanning open tabs for videos...";
  modal.showModal();

  const videoTabs = await api.runtime.sendMessage({ type: "GET_VIDEO_TABS" });
  cachedPickerTabs = Array.isArray(videoTabs) ? videoTabs : [];
  renderTabPickerList(paneIndex);
}

function setMuteAll(muted) {
  panes.forEach((pane) => {
    if (!pane.tabId) return;
    pane.muted = Boolean(muted);
    if (!muted && (pane.volume == null || pane.volume === 0)) {
      pane.volume = 1;
    } else if (muted) {
      pane.volume = 0;
    }
    api.runtime.sendMessage({
      type: "SET_TAB_MUTE",
      tabId: pane.tabId,
      muted
    }).catch(() => {});
  });
  renderGrid();
}

function bindGlobalEvents() {
  if (tabFilterInput) {
    tabFilterInput.addEventListener("input", (e) => {
      saveFilter(e.target.value);
      if (activePickerPaneIndex != null) {
        renderTabPickerList(activePickerPaneIndex);
      }
    });
  }

  if (addAllTabsBtn) {
    addAllTabsBtn.addEventListener("click", handleAddAllFilteredTabs);
  }

  layoutSelect.onchange = async (e) => {
    const val = e.target.value;
    gridContainer.className = `layout-${val}`;
    gridContainer.style.gridTemplateColumns = "";
    gridContainer.style.gridTemplateRows = "";

    const requiredCount =
      val === "3x3" ? 9 :
      val === "hero-stack" ? 6 :
      (val === "1x2" || val === "2x1") ? 2 : 4;
    while (panes.length < requiredCount) {
      panes.push(makeEmptyPane(panes.length));
    }
    updatePromoteDropdowns();
    renderGrid();
    await syncTileWindows({ raisePaneWindows: true });
  };

  if (reflowToggle) {
    reflowToggle.onchange = async () => {
      await syncTileWindows({ raisePaneWindows: true });
    };
  }

  document.getElementById("btn-add-pane").onclick = async () => {
    panes.push(makeEmptyPane(panes.length));
    gridContainer.style.gridTemplateColumns = `repeat(${Math.ceil(Math.sqrt(panes.length))}, 1fr)`;
    gridContainer.style.gridTemplateRows = "";
    updatePromoteDropdowns();
    renderGrid();
    await syncTileWindows();
  };

  document.getElementById("btn-remove-pane").onclick = async () => {
    if (panes.length > 1) {
      const removed = panes.pop();
      updatePromoteDropdowns();
      renderGrid();
      if (removed?.tabId) {
        await api.runtime.sendMessage({ type: "UNMAXIMIZE_TAB", tabId: removed.tabId }).catch(() => {});
      }
      await syncTileWindows();
    }
  };

  document.getElementById("btn-tile-now").onclick = () => syncTileWindows({ forceRefreshWindows: true });
  document.getElementById("btn-mute-all").onclick = () => setMuteAll(true);
  document.getElementById("btn-unmute-all").onclick = () => setMuteAll(false);

  document.getElementById("btn-reload-all").onclick = () => {
    panes.forEach((pane) => {
      if (!pane.tabId) return;
      api.runtime.sendMessage({ type: "RELOAD_TAB", tabId: pane.tabId }).catch(() => {});
    });
  };

  document.getElementById("btn-unload-all").onclick = async () => {
    const restored = await api.runtime.sendMessage({ type: "RESTORE_LAYOUT" }).catch(() => null);
    if (!restored?.ok) return;
    panes.forEach((pane, idx) => {
      panes[idx] = makeEmptyPane(idx);
    });
    renderGrid();
  };

  document.getElementById("btn-close-modal").onclick = () => modal.close();
}

init();