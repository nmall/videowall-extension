const api = globalThis.browser ?? globalThis.chrome;

const params = new URLSearchParams(location.search);
const controllerWindowId = params.get("controllerWindowId")
  ? parseInt(params.get("controllerWindowId"), 10)
  : null;

const FILTER_STORAGE_KEY = "videowall.tabPickerFilter";

let myTabId = null;

let soloPaneIndex = null;
let preSoloMuteSnapshot = null;

async function toggleSoloPane(targetIndex) {
  if (targetIndex < 0 || targetIndex >= panes.length) return;
  const targetPane = panes[targetIndex];
  if (!targetPane?.tabId) return;

  if (soloPaneIndex === targetIndex) {
    // Turn Solo OFF: restore prior mute/volume state for each pane
    if (Array.isArray(preSoloMuteSnapshot)) {
      preSoloMuteSnapshot.forEach((snap, idx) => {
        if (!panes[idx]) return;
        panes[idx].muted = Boolean(snap.muted);
        if (typeof snap.lastVolume === "number" && snap.lastVolume > 0) {
          panes[idx].lastVolume = snap.lastVolume;
        }
        const restoredVol = panes[idx].lastVolume > 0 ? panes[idx].lastVolume : 0.5;
        panes[idx].volume = snap.muted ? 0 : (typeof snap.volume === "number" && snap.volume > 0 ? snap.volume : restoredVol);
      });
    }
    soloPaneIndex = null;
    preSoloMuteSnapshot = null;
  } else {
    // Turn Solo ON (capture prior mute states first if not already in solo)
    if (!Array.isArray(preSoloMuteSnapshot)) {
      preSoloMuteSnapshot = panes.map((p) => ({
        muted: Boolean(p.muted),
        volume: typeof p.volume === "number" ? p.volume : 0,
        lastVolume: typeof p.lastVolume === "number" && p.lastVolume > 0 ? p.lastVolume : 0.5
      }));
    }
    soloPaneIndex = targetIndex;
    panes.forEach((p, idx) => {
      if (idx === targetIndex) {
        const targetVol = typeof p.lastVolume === "number" && p.lastVolume > 0
          ? p.lastVolume
          : (typeof p.volume === "number" && p.volume > 0 ? p.volume : 0.5);
        p.muted = false;
        p.lastVolume = targetVol;
        p.volume = targetVol;
      } else {
        if (!p.muted && typeof p.volume === "number" && p.volume > 0) {
          p.lastVolume = p.volume;
        }
        p.muted = true;
        p.volume = 0;
      }
    });
  }

  renderGrid();
  await Promise.all(
    panes.map((p) => {
      if (!p.tabId) return Promise.resolve();
      return api.runtime.sendMessage({
        type: "SET_TAB_MUTE",
        tabId: p.tabId,
        muted: Boolean(p.muted),
        volume: p.muted ? 0 : (p.lastVolume > 0 ? p.lastVolume : 0.5),
        lastVolume: p.lastVolume > 0 ? p.lastVolume : 0.5
      }).catch(() => {});
    })
  );
  await notifyActiveLayoutTabs();
}

function makeEmptyPane(id, tier = "tertiary") {
  return { id, tier, tabId: null, windowId: null, title: "", url: "", muted: true, volume: 0, lastVolume: 0.5, maximized: false, paused: false };
}

function getDefaultTiersForLayout(layout, count = 6) {
  if (layout === "hero-stack") {
    const base = ["hero", "secondary", "secondary", "tertiary", "tertiary", "tertiary"];
    if (count <= base.length) {
      return base.slice(0, Math.max(count, 1));
    }
    const tiers = base.slice();
    while (tiers.length < count) {
      tiers.push(pickNextBalancedTier(tiers, layout));
    }
    return tiers;
  }
  if (layout === "hero-left" || layout === "hero-top") {
    const tiers = ["hero"];
    for (let i = 1; i < count; i++) tiers.push("secondary");
    return tiers;
  }
  const tiers = [];
  for (let i = 0; i < count; i++) tiers.push("secondary");
  return tiers;
}

function countTiers(paneList) {
  let hero = 0;
  let secondary = 0;
  let tertiary = 0;
  for (const p of paneList) {
    if (p.tier === "hero") hero += 1;
    else if (p.tier === "tertiary") tertiary += 1;
    else secondary += 1;
  }
  return { hero, secondary, tertiary };
}

/**
 * Functional progression for (primary, secondary, tertiary):
 *   (1,2,3) -> (1,3,3) -> (1,3,4) -> (2,3,4) -> (2,4,4) -> (3,4,4)
 * - If secondary < tertiary and secondary < primary + 2: bump secondary to catch up
 * - Else if tertiary <= secondary (i.e. tertiary < secondary + 1): bump tertiary to step ahead
 * - Else: bump primary (hero)
 */
function nextBalancedTuple(p, s, t) {
  if (s < t && s < p + 2) {
    return [p, s + 1, t];
  }
  if (t <= s) {
    return [p, s, t + 1];
  }
  return [p + 1, s, t];
}

function pickNextBalancedTier(paneOrTierList, layout = layoutSelect?.value || "hero-stack") {
  const counts = Array.isArray(paneOrTierList) && typeof paneOrTierList[0] === "string"
    ? paneOrTierList.reduce(
        (acc, t) => {
          if (t === "hero") acc.hero += 1;
          else if (t === "tertiary") acc.tertiary += 1;
          else acc.secondary += 1;
          return acc;
        },
        { hero: 0, secondary: 0, tertiary: 0 }
      )
    : countTiers(paneOrTierList);

  if (layout === "hero-stack") {
    if (counts.hero === 0) return "hero";
    const [np, ns, nt] = nextBalancedTuple(counts.hero, counts.secondary, counts.tertiary);
    if (np > counts.hero) return "hero";
    if (ns > counts.secondary) return "secondary";
    if (nt > counts.tertiary) return "tertiary";
    return "secondary";
  }

  if (layout === "hero-left" || layout === "hero-top") {
    return counts.hero === 0 ? "hero" : "secondary";
  }

  return "secondary";
}

function reindexPanes() {
  panes.forEach((pane, idx) => {
    pane.id = idx;
  });
}

function insertBalancedPane(preferredTier = null) {
  const layout = layoutSelect?.value || "hero-stack";
  const chosenTier = preferredTier || pickNextBalancedTier(panes, layout);

  let insertAt = panes.length;
  if (chosenTier === "hero") {
    const lastHeroIdx = panes.map((p) => p.tier).lastIndexOf("hero");
    insertAt = lastHeroIdx >= 0 ? lastHeroIdx + 1 : 0;
  } else if (chosenTier === "secondary") {
    const lastSecIdx = panes.map((p) => p.tier).lastIndexOf("secondary");
    const lastHeroIdx = panes.map((p) => p.tier).lastIndexOf("hero");
    insertAt = lastSecIdx >= 0 ? lastSecIdx + 1 : (lastHeroIdx >= 0 ? lastHeroIdx + 1 : panes.length);
  }

  const newPane = makeEmptyPane(insertAt, chosenTier);
  panes.splice(insertAt, 0, newPane);
  reindexPanes();
  return insertAt;
}


async function removePaneAtIndex(index) {
  if (panes.length <= 1 || index < 0 || index >= panes.length) return;
  const [removed] = panes.splice(index, 1);
  customColRatios = null;
  customRowSplits.clear();
  reindexPanes();
  updatePromoteDropdowns();
  applyMuteNonPrimaryPolicy();
  renderGrid();
  if (removed?.tabId) {
    await api.runtime.sendMessage({ type: "UNMAXIMIZE_TAB", tabId: removed.tabId }).catch(() => {});
  }
  await notifyActiveLayoutTabs();
  await syncTileWindows({ reflowOverride: true, raisePaneWindows: true });
}

function removeBalancedPane() {
  if (panes.length <= 1) return null;

  const removalPriority = ["tertiary", "secondary", "hero"];
  let removeIdx = -1;

  for (const tier of removalPriority) {
    for (let i = panes.length - 1; i >= 0; i--) {
      if (panes[i].tier === tier && panes[i].tabId == null) {
        removeIdx = i;
        break;
      }
    }
    if (removeIdx >= 0) break;
  }

  if (removeIdx < 0) {
    for (const tier of removalPriority) {
      const idx = panes.map((p) => p.tier).lastIndexOf(tier);
      if (idx >= 0 && panes.length > 1) {
        removeIdx = idx;
        break;
      }
    }
  }

  if (removeIdx < 0) removeIdx = panes.length - 1;
  const [removed] = panes.splice(removeIdx, 1);
  reindexPanes();
  return removed || null;
}

let panes = getDefaultTiersForLayout("hero-stack", 6).map((tier, id) => makeEmptyPane(id, tier));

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
    idx = insertBalancedPane();
    updatePromoteDropdowns();
  }

  if (existingIdx >= 0 && existingIdx !== idx) {
    const prevTier = panes[existingIdx].tier;
    panes[existingIdx] = makeEmptyPane(existingIdx, prevTier);
  }

  const previousTabId = panes[idx].tabId;
  const wasSameTab = previousTabId === tab.tabId;
  const slotWindowId = panes[idx].windowId ?? (idx === 0 ? (tab.windowId ?? null) : null);

  if (previousTabId && !wasSameTab) {
    await api.runtime.sendMessage({ type: "UNASSIGN_TAB", tabId: previousTabId }).catch(() => {});
  }

  panes[idx] = {
    ...panes[idx],
    id: idx,
    tabId: tab.tabId,
    windowId: slotWindowId,
    title: tab.title || `Tab #${tab.tabId}`,
    url: tab.url || "",
    muted: true,
    volume: 0,
    lastVolume: 0.5
  };

  renderGrid();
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
    } else if (cmd.type === "LAYOUT_TAB_CLOSED" || cmd.type === "LAYOUT_WINDOW_CLOSED") {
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
  } else if (msg.type === "SOLO_PANE_FROM_WINDOW") {
    const srcIdx = (msg.sourceTabId ?? msg.tabId) != null
      ? panes.findIndex((p) => p.tabId === (msg.sourceTabId ?? msg.tabId))
      : msg.sourcePaneIndex;
    if (srcIdx >= 0 && srcIdx < panes.length) {
      void toggleSoloPane(srcIdx);
    }
  } else if (msg.type === "PANE_MAXIMIZE_SYNC") {
    const idx = msg.tabId != null
      ? panes.findIndex((p) => p.tabId === msg.tabId)
      : msg.paneIndex;
    if (idx >= 0 && idx < panes.length) {
      panes[idx].maximized = Boolean(msg.maximized);
      renderGrid();
    }
  } else if (msg.type === "WINDOW_PLAYBACK_CHANGED") {
    const idx = (msg.sourceTabId ?? msg.tabId) != null
      ? panes.findIndex((p) => p.tabId === (msg.sourceTabId ?? msg.tabId))
      : msg.paneIndex;
    if (idx >= 0 && panes[idx]) {
      const nextPaused = Boolean(msg.paused);
      if (panes[idx].paused !== nextPaused) {
        panes[idx].paused = nextPaused;
        renderGrid();
      }
    }
  } else if (msg.type === "WINDOW_AUDIO_CHANGED") {
    const idx = msg.sourceTabId != null
      ? panes.findIndex((p) => p.tabId === msg.sourceTabId)
      : msg.paneIndex;
    if (idx >= 0 && panes[idx]) {
      const nextMuted = Boolean(msg.muted);
      panes[idx].muted = nextMuted;
      if (typeof msg.lastVolume === "number" && msg.lastVolume > 0) {
        panes[idx].lastVolume = msg.lastVolume;
      } else if (!nextMuted && typeof msg.volume === "number" && msg.volume > 0) {
        panes[idx].lastVolume = msg.volume;
      }
      if (typeof msg.volume === "number") {
        panes[idx].volume = nextMuted ? 0 : msg.volume;
      } else {
        panes[idx].volume = nextMuted ? 0 : (panes[idx].lastVolume || 0.5);
      }
      renderGrid();
    }
  } else if (msg.type === "TILE_WINDOWS_FROM_WINDOW") {
    syncTileWindows({ forceRefreshWindows: true });
  } else if (msg.type === "UNASSIGN_FROM_WINDOW") {
    const idx = (msg.sourceTabId ?? msg.tabId) != null
      ? panes.findIndex((p) => p.tabId === (msg.sourceTabId ?? msg.tabId))
      : msg.paneIndex;
    if (idx >= 0 && idx < panes.length) {
      void unassignPane(idx);
    }
  } else if (msg.type === "ADD_TAB_TO_LAYOUT") {
    applyAddTabCommand(msg);
  } else if (msg.type === "LAYOUT_TAB_CLOSED") {
    const paneIndex = panes.findIndex((pane) => pane.tabId === msg.tabId);
    if (paneIndex >= 0) {
      const tier = panes[paneIndex].tier;
      panes[paneIndex] = makeEmptyPane(paneIndex, tier);
      if (soloPaneIndex === paneIndex) {
        soloPaneIndex = null;
        preSoloMuteSnapshot = null;
      }
      renderGrid();
    }
  } else if (msg.type === "LAYOUT_WINDOW_CLOSED") {
    const paneIndex = panes.findIndex((pane) =>
      pane.windowId === msg.windowId && (msg.tabId == null || pane.tabId === msg.tabId)
    );
    if (paneIndex >= 0) {
      const keepTier = panes[paneIndex].tier;
      panes[paneIndex] = makeEmptyPane(paneIndex, keepTier);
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

async function syncTileWindows({ focusTabId = null, addedTabIds = [], forceRefreshWindows = false, raisePaneWindows = false, reflowOverride = null } = {}) {
  const slots = panes.map((p, paneIndex) => ({
    paneIndex,
    tier: p.tier,
    tabId: p.tabId,
    windowId: p.windowId,
    overlay: {
      paneIndex,
      promoteTargets,
      paneCount: panes.length,
      muted: Boolean(p.muted),
      volume: p.muted ? 0 : (typeof p.volume === "number" && p.volume > 0 ? p.volume : (p.lastVolume || 0.5)),
      lastVolume: typeof p.lastVolume === "number" && p.lastVolume > 0 ? p.lastVolume : 0.5
    }
  }));

  const res = await api.runtime.sendMessage({
    type: "TILE_PANES",
    controllerWindowId,
    devicePixelRatio: window.devicePixelRatio,
    layout: layoutSelect.value,
    customBoundaries: {
      colRatios: Array.isArray(customColRatios) ? customColRatios : null,
      rowSplits: Object.fromEntries(customRowSplits.entries())
    },
    reflow: reflowOverride !== null ? Boolean(reflowOverride) : Boolean(reflowToggle?.checked),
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
    const activePaneIndices = new Set(res.slots.map((s) => s.paneIndex));
    panes.forEach((p, idx) => {
      if (!p.tabId && !activePaneIndices.has(idx)) {
        p.windowId = null;
      }
    });
    for (const s of res.slots) {
      if (panes[s.paneIndex]) {
        panes[s.paneIndex].windowId = s.windowId;
      }
    }
    renderGrid();
  }
}

async function swapPanes(idxA, idxB, focusTargetIdx = null) {
  const fields = ["tabId", "title", "url", "muted", "volume", "lastVolume", "paused", "maximized"];
  const hasEmpty = !panes[idxA].tabId || !panes[idxB].tabId;
  if (hasEmpty) {
    fields.push("windowId");
  }
  for (const key of fields) {
    const tmp = panes[idxA][key];
    panes[idxA][key] = panes[idxB][key];
    panes[idxB][key] = tmp;
  }
  if (hasEmpty) {
    for (const i of [idxA, idxB]) {
      if (!panes[i].tabId) {
        panes[i] = makeEmptyPane(i, panes[i].tier);
      }
    }
  }
  applyMuteNonPrimaryPolicy();
  renderGrid();

  const focusTabId = focusTargetIdx != null ? panes[focusTargetIdx]?.tabId : null;
  await syncTileWindows({ focusTabId, forceRefreshWindows: true });
}

function gcd(a, b) {
  let x = Math.max(1, Math.abs(Math.round(a)));
  let y = Math.max(1, Math.abs(Math.round(b)));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcm(a, b) {
  return Math.max(1, Math.round((a * b) / gcd(a, b)));
}

function gcd(a, b) {
  let x = Math.max(1, Math.abs(Math.round(a)));
  let y = Math.max(1, Math.abs(Math.round(b)));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcm(a, b) {
  return Math.max(1, Math.round((a * b) / gcd(a, b)));
}

function gcd(a, b) {
  let x = Math.max(1, Math.abs(Math.round(a)));
  let y = Math.max(1, Math.abs(Math.round(b)));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcm(a, b) {
  return Math.max(1, Math.round((a * b) / gcd(a, b)));
}


// Boundary split state (normalized 0..1 ratios) for interactive boundary dragging
let customColRatios = null; // e.g. [0.50, 0.28] for 3 cols -> widths [50%, 28%, 22%]
let customRowSplits = new Map(); // key -> array of cumulative ratios in (0, 1)

function getDefaultColumnRatios(layout, counts) {
  if (layout === "hero-stack") {
    const weights = [];
    if (counts.hero > 0) weights.push(3.2);
    if (counts.secondary > 0) weights.push(1.8);
    if (counts.tertiary > 0) weights.push(1.4);
    if (!weights.length) return [1];
    const sum = weights.reduce((a, b) => a + b, 0);
    return weights.map((w) => w / sum);
  }
  if (layout === "1x2") return [0.5, 0.5];
  if (layout === "2x1") return [1];
  if (layout === "3x3") return [1 / 3, 1 / 3, 1 / 3];
  if (layout === "hero-left") return [1.85 / 2.85, 1 / 2.85];
  if (layout === "hero-top") return [1 / 3, 1 / 3, 1 / 3];
  const cols = Math.max(1, Math.round(Math.sqrt(Math.max(1, panes.length))));
  return Array.from({ length: cols }, () => 1 / cols);
}

function ensureColumnRatios(layout, counts) {
  const defaults = getDefaultColumnRatios(layout, counts);
  if (!Array.isArray(customColRatios) || customColRatios.length !== defaults.length) {
    customColRatios = defaults;
  }
  return customColRatios;
}

function startBoundaryDrag(e, mode, meta) {
  e.preventDefault();
  e.stopPropagation();

  const rect = gridContainer.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const handleEl = e.currentTarget;
  handleEl.classList.add("active");
  document.body.classList.add(mode === "col" ? "resizing-col" : "resizing-row");

  const counts = countTiers(panes);
  const layout = layoutSelect?.value || "hero-stack";
  const cols = ensureColumnRatios(layout, counts).slice();
  const rowKey = meta.rowGroupKey || "default";
  const rowCount = Math.max(2, meta.rowCount || 2);
  let rowRatios = customRowSplits.get(rowKey);
  if (!Array.isArray(rowRatios) || rowRatios.length !== rowCount) {
    rowRatios = Array.from({ length: rowCount }, () => 1 / rowCount);
  } else {
    rowRatios = rowRatios.slice();
  }

  const onMove = (moveEvent) => {
    if (mode === "col") {
      const colIdx = meta.colIndex;
      if (colIdx < 0 || colIdx >= cols.length - 1) return;
      const combined = cols[colIdx] + cols[colIdx + 1];
      const minShare = 0.12;
      const maxShare = Math.max(minShare, combined - minShare);

      // Compute left edge of colIdx in normalized container space
      let leftEdge = 0;
      for (let i = 0; i < colIdx; i++) leftEdge += cols[i];
      const relX = Math.max(0, Math.min(1, (moveEvent.clientX - rect.left) / rect.width));
      const nextFirst = Math.max(minShare, Math.min(maxShare, relX - leftEdge));
      cols[colIdx] = nextFirst;
      cols[colIdx + 1] = Math.max(minShare, combined - nextFirst);

      customColRatios = cols;
      gridContainer.style.gridTemplateColumns = cols.map((c) => `${(c * 100).toFixed(2)}%`).join(" ");
    } else {
      const rowIdx = meta.rowIndex;
      const groupTopPx = meta.groupTopPx ?? rect.top;
      const groupHeightPx = Math.max(40, meta.groupHeightPx ?? rect.height);
      if (rowIdx < 0 || rowIdx >= rowRatios.length - 1) return;

      const combined = rowRatios[rowIdx] + rowRatios[rowIdx + 1];
      const minShare = 0.14;
      const maxShare = Math.max(minShare, combined - minShare);

      let topEdge = 0;
      for (let i = 0; i < rowIdx; i++) topEdge += rowRatios[i];
      const relY = Math.max(0, Math.min(1, (moveEvent.clientY - groupTopPx) / groupHeightPx));
      const nextFirst = Math.max(minShare, Math.min(maxShare, relY - topEdge));
      rowRatios[rowIdx] = nextFirst;
      rowRatios[rowIdx + 1] = Math.max(minShare, combined - nextFirst);

      customRowSplits.set(rowKey, rowRatios);
      renderGrid();
    }
  };

  const onUp = async () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    handleEl.classList.remove("active");
    document.body.classList.remove("resizing-col", "resizing-row");
    await syncTileWindows({ raisePaneWindows: false });
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function gcd(a, b) {
  let x = Math.max(1, Math.abs(Math.round(a)));
  let y = Math.max(1, Math.abs(Math.round(b)));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcm(a, b) {
  return Math.max(1, Math.round((a * b) / gcd(a, b)));
}

function getRowRatioList(groupKey, count) {
  const existing = customRowSplits.get(groupKey);
  if (Array.isArray(existing) && existing.length === count) return existing;
  return Array.from({ length: Math.max(1, count) }, () => 1 / Math.max(1, count));
}


async function unassignPane(index) {
  const pane = panes[index];
  if (!pane) return;
  const tabId = pane.tabId;
  const tier = pane.tier;
  if (soloPaneIndex === index) {
    soloPaneIndex = null;
    preSoloMuteSnapshot = null;
  }
  panes[index] = makeEmptyPane(index, tier);
  renderGrid();
  if (tabId) {
    await api.runtime.sendMessage({ type: "UNASSIGN_TAB", tabId }).catch(() => {});
  }
  await notifyActiveLayoutTabs();
}

async function deletePaneAt(index) {
  if (index < 0 || index >= panes.length) return;
  const removedPane = panes[index];
  const remaining = panes
    .filter((_, idx) => idx !== index)
    .map((p, idx) => ({ ...p, id: idx }));

  let movedToFreePane = false;
  if (removedPane?.tabId) {
    const freeIdx = remaining.findIndex((p) => !p.tabId);
    if (freeIdx >= 0) {
      remaining[freeIdx] = {
        ...remaining[freeIdx],
        id: freeIdx,
        tabId: removedPane.tabId,
        windowId: removedPane.windowId ?? remaining[freeIdx].windowId ?? null,
        title: removedPane.title,
        url: removedPane.url,
        muted: removedPane.muted,
        volume: removedPane.volume,
        lastVolume: removedPane.lastVolume ?? 0.5,
        paused: removedPane.paused,
        maximized: removedPane.maximized
      };
      movedToFreePane = true;
    } else {
      await api.runtime.sendMessage({ type: "UNASSIGN_TAB", tabId: removedPane.tabId }).catch(() => {});
    }
  }

  panes = remaining;
  if (soloPaneIndex === index) {
    soloPaneIndex = null;
    preSoloMuteSnapshot = null;
  } else if (typeof soloPaneIndex === "number" && soloPaneIndex > index) {
    soloPaneIndex -= 1;
  }

  updatePromoteDropdowns();
  renderGrid();
  await notifyActiveLayoutTabs();
  if (movedToFreePane || panes.some((p) => Boolean(p.tabId))) {
    await syncTileWindows({ forceRefreshWindows: true });
  }
}

function renderGrid() {
  gridContainer.innerHTML = "";

  const counts = countTiers(panes);
  const currentLayout = layoutSelect?.value || "hero-stack";
  const isHeroStack = currentLayout === "hero-stack";
  gridContainer.className = `layout-${currentLayout}`;

  const colRatios = ensureColumnRatios(currentLayout, counts);
  const colCount = colRatios.length;
  gridContainer.style.gridTemplateColumns = colRatios.map((r) => `${(r * 100).toFixed(2)}%`).join(" ");

  let totalRowUnits = 6;
  if (isHeroStack) {
    totalRowUnits = [counts.hero, counts.secondary, counts.tertiary]
      .filter((n) => n > 0)
      .reduce((acc, n) => lcm(acc, n), 1) * 10;
    gridContainer.style.gridTemplateRows = `repeat(${totalRowUnits}, 1fr)`;
  } else {
    gridContainer.style.gridTemplateRows = "";
  }

  let heroSeen = 0;
  let secSeen = 0;
  let tertSeen = 0;

  const heroColIdx = counts.hero > 0 ? 0 : -1;
  const secColIdx = counts.secondary > 0 ? (heroColIdx >= 0 ? heroColIdx + 1 : 0) : -1;
  const tertColIdx = counts.tertiary > 0 ? ((secColIdx >= 0 ? secColIdx : heroColIdx) >= 0 ? (secColIdx >= 0 ? secColIdx : heroColIdx) + 1 : 0) : -1;

  const heroRows = getRowRatioList("hero-stack:hero", Math.max(1, counts.hero));
  const secRows = getRowRatioList("hero-stack:secondary", Math.max(1, counts.secondary));
  const tertRows = getRowRatioList("hero-stack:tertiary", Math.max(1, counts.tertiary));

  function rowSpanFromRatios(ratios, idx, totalUnits) {
    let startFrac = 0;
    for (let i = 0; i < idx; i++) startFrac += ratios[i];
    let endFrac = startFrac + (ratios[idx] ?? (1 / ratios.length));
    if (idx === ratios.length - 1) endFrac = 1;
    const startRow = Math.max(1, Math.min(totalUnits, Math.round(startFrac * totalUnits) + 1));
    const endRow = idx === ratios.length - 1
      ? totalUnits + 1
      : Math.max(startRow + 1, Math.min(totalUnits + 1, Math.round(endFrac * totalUnits) + 1));
    return [startRow, endRow];
  }

  panes.forEach((pane, index) => {
    const paneEl = document.createElement("div");
    paneEl.className = "pane";
    paneEl.dataset.index = index;
    paneEl.dataset.tier = pane.tier || "secondary";

    let assignedColIdx = index % Math.max(1, colCount);
    let canResizeRight = assignedColIdx < colCount - 1;
    let rowDragMeta = null;

    if (isHeroStack) {
      if (pane.tier === "hero") {
        const idxInTier = heroSeen++;
        assignedColIdx = heroColIdx;
        canResizeRight = assignedColIdx < colCount - 1;
        const [rStart, rEnd] = rowSpanFromRatios(heroRows, idxInTier, totalRowUnits);
        paneEl.style.gridColumn = `${assignedColIdx + 1}`;
        paneEl.style.gridRow = `${rStart} / ${rEnd}`;
        if (idxInTier < counts.hero - 1) {
          rowDragMeta = {
            rowGroupKey: "hero-stack:hero",
            rowCount: counts.hero,
            rowIndex: idxInTier
          };
        }
      } else if (pane.tier === "tertiary") {
        const idxInTier = tertSeen++;
        assignedColIdx = tertColIdx;
        canResizeRight = assignedColIdx < colCount - 1;
        const [rStart, rEnd] = rowSpanFromRatios(tertRows, idxInTier, totalRowUnits);
        paneEl.style.gridColumn = `${assignedColIdx + 1}`;
        paneEl.style.gridRow = `${rStart} / ${rEnd}`;
        if (idxInTier < counts.tertiary - 1) {
          rowDragMeta = {
            rowGroupKey: "hero-stack:tertiary",
            rowCount: counts.tertiary,
            rowIndex: idxInTier
          };
        }
      } else {
        const idxInTier = secSeen++;
        assignedColIdx = secColIdx;
        canResizeRight = assignedColIdx < colCount - 1;
        const [rStart, rEnd] = rowSpanFromRatios(secRows, idxInTier, totalRowUnits);
        paneEl.style.gridColumn = `${assignedColIdx + 1}`;
        paneEl.style.gridRow = `${rStart} / ${rEnd}`;
        if (idxInTier < counts.secondary - 1) {
          rowDragMeta = {
            rowGroupKey: "hero-stack:secondary",
            rowCount: counts.secondary,
            rowIndex: idxInTier
          };
        }
      }
    }

    if (canResizeRight && colCount > 1) {
      const rightHandle = document.createElement("div");
      rightHandle.className = "pane-resize-handle pane-resize-handle-right";
      rightHandle.title = "Drag to resize column boundary";
      rightHandle.addEventListener("pointerdown", (ev) => {
        startBoundaryDrag(ev, "col", { colIndex: assignedColIdx });
      });
      paneEl.appendChild(rightHandle);
    }

    if (rowDragMeta) {
      const bottomHandle = document.createElement("div");
      bottomHandle.className = "pane-resize-handle pane-resize-handle-bottom";
      bottomHandle.title = "Drag to resize vertical boundary";
      bottomHandle.addEventListener("pointerdown", (ev) => {
        const containerRect = gridContainer.getBoundingClientRect();
        startBoundaryDrag(ev, "row", {
          ...rowDragMeta,
          groupTopPx: containerRect.top,
          groupHeightPx: containerRect.height
        });
      });
      paneEl.appendChild(bottomHandle);
    }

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
    const tierTag = (pane.tier || "sec").slice(0, 4).toUpperCase();
    badge.textContent = isHeroStack ? `Pane ${index + 1} · ${tierTag}` : `Pane ${index + 1}`;
    badge.title = "Drag onto another pane to swap windows";
    badge.draggable = true;
    badge.addEventListener("dragstart", () => { dragSourceIndex = index; });

    const actions = document.createElement("div");
    actions.className = "overlay-actions";

    const pickBtn = document.createElement("button");
    pickBtn.textContent = "📺";
    pickBtn.title = "Assign Video Tab";
    pickBtn.onclick = () => openTabPicker(index);

    const playPausePaneBtn = document.createElement("button");
    const isPanePaused = Boolean(pane.paused);
    playPausePaneBtn.textContent = isPanePaused ? "▶" : "⏸";
    playPausePaneBtn.title = isPanePaused ? "Play Pane Video" : "Pause Pane Video";
    playPausePaneBtn.disabled = !pane.tabId;
    playPausePaneBtn.onclick = async () => {
      if (!pane.tabId) return;
      const nextPaused = !pane.paused;
      pane.paused = nextPaused;
      const action = nextPaused ? "pause" : "play";
      playPausePaneBtn.textContent = nextPaused ? "▶" : "⏸";
      playPausePaneBtn.title = nextPaused ? "Play Pane Video" : "Pause Pane Video";
      await api.runtime.sendMessage({
        type: "TOGGLE_PLAY_PAUSE_ALL",
        tabIds: [pane.tabId],
        action
      }).catch(() => {});
      renderGrid();
    };

    const maxPaneBtn = document.createElement("button");
    const isPaneMax = Boolean(pane.maximized);
    maxPaneBtn.textContent = isPaneMax ? "🗗" : "⛶";
    maxPaneBtn.title = isPaneMax ? "Unmaximize Pane" : "Maximize Pane";
    maxPaneBtn.disabled = !pane.tabId;
    if (isPaneMax) {
      maxPaneBtn.style.borderColor = "#38bdf8";
      maxPaneBtn.style.background = "rgba(56, 189, 248, 0.22)";
    }
    maxPaneBtn.onclick = async () => {
      if (!pane.tabId) return;
      const nextMax = !pane.maximized;
      pane.maximized = nextMax;
      await api.runtime.sendMessage({
        type: "SET_TAB_MAXIMIZED",
        tabId: pane.tabId,
        enabled: nextMax,
        overlay: {
          paneIndex: index,
          promoteTargets,
          paneCount: panes.length,
          muted: Boolean(pane.muted),
          volume: typeof pane.volume === "number" ? pane.volume : (pane.muted ? 0 : 1)
        }
      }).catch(() => {});
      renderGrid();
    };

    const mutePaneBtn = document.createElement("button");
    mutePaneBtn.textContent = pane.muted ? "🔇" : "🔊";
    mutePaneBtn.title = pane.muted ? "Unmute Pane Audio" : "Mute Pane Audio";
    mutePaneBtn.disabled = !pane.tabId;
    mutePaneBtn.onclick = async () => {
      if (!pane.tabId) return;
      const nextMuted = !pane.muted;
      if (!nextMuted) {
        const targetVol = typeof pane.lastVolume === "number" && pane.lastVolume > 0 ? pane.lastVolume : 0.5;
        pane.lastVolume = targetVol;
        pane.muted = false;
        pane.volume = targetVol;
      } else {
        if (typeof pane.volume === "number" && pane.volume > 0) {
          pane.lastVolume = pane.volume;
        }
        pane.muted = true;
        pane.volume = 0;
      }
      await api.runtime.sendMessage({
        type: "SET_TAB_MUTE",
        tabId: pane.tabId,
        muted: nextMuted,
        volume: pane.volume,
        lastVolume: pane.lastVolume || 0.5
      }).catch(() => {});
      renderGrid();
    };

    const soloPaneBtn = document.createElement("button");
    const isSoloed = soloPaneIndex === index;
    soloPaneBtn.textContent = isSoloed ? "🎧 On" : "🎧";
    soloPaneBtn.title = isSoloed
      ? "Exit Solo (Restore Previous Mute States)"
      : "Solo This Pane (Unmute This, Mute Others)";
    soloPaneBtn.disabled = !pane.tabId;
    if (isSoloed) {
      soloPaneBtn.style.borderColor = "#38bdf8";
      soloPaneBtn.style.background = "rgba(56, 189, 248, 0.22)";
    }
    soloPaneBtn.onclick = () => toggleSoloPane(index);

    const priorityPromoteBtns = [];
    promoteTargets.forEach((targetIdx) => {
      if (targetIdx < panes.length && targetIdx !== index) {
        const pBtn = document.createElement("button");
        pBtn.className = "btn-promote btn-promote-priority";
        pBtn.textContent = `⇄ P${targetIdx + 1}`;
        pBtn.title = pane.tabId
          ? `Promote / Swap Pane ${index + 1} with Pane ${targetIdx + 1}`
          : `Swap Empty Pane ${index + 1} with Pane ${targetIdx + 1}`;
        pBtn.disabled = false;
        pBtn.style.borderColor = "rgba(56, 189, 248, 0.55)";
        pBtn.style.background = "rgba(56, 189, 248, 0.14)";
        pBtn.style.color = "#e0f2fe";
        pBtn.style.fontWeight = "600";
        pBtn.onclick = () => {
          swapPanes(index, targetIdx, targetIdx);
        };
        priorityPromoteBtns.push(pBtn);
      }
    });

    const moreWrap = document.createElement("div");
    moreWrap.style.position = "relative";
    moreWrap.style.display = "inline-block";

    const moreBtn = document.createElement("button");
    moreBtn.textContent = "⋯";
    moreBtn.title = "Reload / Unassign / Remove Pane";

    const moreMenu = document.createElement("div");
    moreMenu.className = "pane-more-menu";
    moreMenu.style.display = "none";
    moreMenu.style.position = "absolute";
    moreMenu.style.right = "0";
    moreMenu.style.top = "100%";
    moreMenu.style.marginTop = "4px";
    moreMenu.style.zIndex = "50";
    moreMenu.style.background = "#18181b";
    moreMenu.style.border = "1px solid rgba(255,255,255,0.18)";
    moreMenu.style.borderRadius = "6px";
    moreMenu.style.padding = "4px";
    moreMenu.style.flexDirection = "column";
    moreMenu.style.gap = "2px";
    moreMenu.style.minWidth = "130px";

    const reloadBtn = document.createElement("button");
    reloadBtn.textContent = "↻ Reload Tab";
    reloadBtn.disabled = !pane.tabId;
    reloadBtn.onclick = () => {
      moreMenu.style.display = "none";
      if (pane.tabId) api.tabs.reload(pane.tabId).catch(() => {});
    };

    const removeFromLayoutBtn = document.createElement("button");
    removeFromLayoutBtn.textContent = "⏏ Unassign Tab";
    removeFromLayoutBtn.disabled = !pane.tabId;
    removeFromLayoutBtn.onclick = () => {
      moreMenu.style.display = "none";
      unassignPane(index);
    };

    const deletePaneBtn = document.createElement("button");
    deletePaneBtn.textContent = "✕ Delete Pane";
    deletePaneBtn.onclick = () => {
      moreMenu.style.display = "none";
      deletePaneAt(index);
    };

    moreMenu.append(reloadBtn, removeFromLayoutBtn, deletePaneBtn);

    moreBtn.onclick = (e) => {
      e.stopPropagation();
      const isOpen = moreMenu.style.display === "flex";
      document.querySelectorAll(".pane-more-menu").forEach((m) => { m.style.display = "none"; });
      moreMenu.style.display = isOpen ? "none" : "flex";
    };

    moreWrap.append(moreBtn, moreMenu);
    const reloadPaneBtn = document.createElement("button");
    reloadPaneBtn.textContent = "↻";
    reloadPaneBtn.title = "Reload Pane & Re-inject Overlay";
    reloadPaneBtn.disabled = !pane.tabId;
    reloadPaneBtn.onclick = async () => {
      if (!pane.tabId) return;
      await api.runtime.sendMessage({ type: "RELOAD_PANE_TAB", tabId: pane.tabId }).catch(() => {});
    };

    actions.append(...priorityPromoteBtns, pickBtn, playPausePaneBtn, maxPaneBtn, mutePaneBtn, soloPaneBtn, reloadPaneBtn, moreWrap);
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
      const volPct = Math.round((pane.muted ? 0 : (pane.volume > 0 ? pane.volume : (pane.lastVolume ?? 0.5))) * 100);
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
    insertBalancedPane();
  }

  const duplicateIdx = panes.findIndex((p, pIdx) => pIdx !== idx && p.tabId === tab.tabId);
  if (duplicateIdx >= 0) {
    panes[duplicateIdx] = makeEmptyPane(duplicateIdx, panes[duplicateIdx].tier);
  }

  const targetPane = panes[idx];
  const previousTabId = targetPane.tabId;
  const wasSameTab = previousTabId === tab.tabId;
  const slotWindowId = targetPane.windowId ?? (idx === 0 ? (tab.windowId ?? null) : null);

  if (previousTabId && !wasSameTab) {
    await api.runtime.sendMessage({ type: "UNASSIGN_TAB", tabId: previousTabId }).catch(() => {});
  }

  targetPane.tabId = tab.tabId;
  targetPane.windowId = slotWindowId;
  targetPane.title = tab.title || `Tab #${tab.tabId}`;
  targetPane.url = tab.url || "";
  targetPane.muted = true;
  targetPane.volume = 0;
  targetPane.lastVolume = 0.5;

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
        nextEmptyIdx = insertBalancedPane();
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
  if (!muted && muteNonPrimaryEnabled) {
    const primaryIdx = getPrimaryPaneIndex();
    panes.forEach((pane, idx) => {
      if (!pane.tabId) return;
      const shouldMute = idx !== primaryIdx;
      if (!shouldMute) {
        const targetVol = typeof pane.lastVolume === "number" && pane.lastVolume > 0 ? pane.lastVolume : 0.5;
        pane.lastVolume = targetVol;
        pane.muted = false;
        pane.volume = targetVol;
      } else {
        if (!pane.muted && typeof pane.volume === "number" && pane.volume > 0) {
          pane.lastVolume = pane.volume;
        }
        pane.muted = true;
        pane.volume = 0;
      }
      api.runtime.sendMessage({
        type: "SET_TAB_MUTE",
        tabId: pane.tabId,
        muted: shouldMute,
        volume: pane.volume,
        lastVolume: pane.lastVolume || 0.5
      }).catch(() => {});
    });
    renderGrid();
    return;
  }
  panes.forEach((pane) => {
    if (!pane.tabId) return;
    const shouldMute = Boolean(muted);
    if (!shouldMute) {
      const targetVol = typeof pane.lastVolume === "number" && pane.lastVolume > 0 ? pane.lastVolume : 0.5;
      pane.lastVolume = targetVol;
      pane.muted = false;
      pane.volume = targetVol;
    } else {
      if (!pane.muted && typeof pane.volume === "number" && pane.volume > 0) {
        pane.lastVolume = pane.volume;
      }
      pane.muted = true;
      pane.volume = 0;
    }
    api.runtime.sendMessage({
      type: "SET_TAB_MUTE",
      tabId: pane.tabId,
      muted: shouldMute,
      volume: pane.volume,
      lastVolume: pane.lastVolume || 0.5
    }).catch(() => {});
  });
  renderGrid();
}


const CUSTOM_LAYOUTS_KEY = "videowall.customLayouts.v1";
const DEFAULT_LAYOUT_KEY = "videowall.defaultLayout.v1";
const MUTE_NON_PRIMARY_KEY = "videowall.muteNonPrimary.v1";

let customLayouts = {};
let savedDefaultLayout = "hero-stack";
let muteNonPrimaryEnabled = false;

function getPrimaryPaneIndex() {
  const heroIdx = panes.findIndex((p) => p.tier === "hero");
  return heroIdx >= 0 ? heroIdx : 0;
}

function applyMuteNonPrimaryPolicy() {
  if (!muteNonPrimaryEnabled) return;
  const primaryIdx = getPrimaryPaneIndex();
  panes.forEach((pane, idx) => {
    if (!pane.tabId) return;
    const shouldMute = idx !== primaryIdx;
    if (pane.muted !== shouldMute) {
      if (!shouldMute) {
        const targetVol = typeof pane.lastVolume === "number" && pane.lastVolume > 0 ? pane.lastVolume : 0.5;
        pane.lastVolume = targetVol;
        pane.muted = false;
        pane.volume = targetVol;
      } else {
        if (typeof pane.volume === "number" && pane.volume > 0) {
          pane.lastVolume = pane.volume;
        }
        pane.muted = true;
        pane.volume = 0;
      }
      api.runtime.sendMessage({
        type: "SET_TAB_MUTE",
        tabId: pane.tabId,
        muted: shouldMute,
        volume: pane.volume,
        lastVolume: pane.lastVolume || 0.5
      }).catch(() => {});
    }
  });
}

async function loadSavedPreferences() {
  try {
    const raw = await api.storage?.local?.get([CUSTOM_LAYOUTS_KEY, DEFAULT_LAYOUT_KEY, MUTE_NON_PRIMARY_KEY]);
    if (raw?.[CUSTOM_LAYOUTS_KEY] && typeof raw[CUSTOM_LAYOUTS_KEY] === "object") {
      customLayouts = raw[CUSTOM_LAYOUTS_KEY];
    }
    if (typeof raw?.[DEFAULT_LAYOUT_KEY] === "string" && raw[DEFAULT_LAYOUT_KEY]) {
      savedDefaultLayout = raw[DEFAULT_LAYOUT_KEY];
    }
    if (typeof raw?.[MUTE_NON_PRIMARY_KEY] === "boolean") {
      muteNonPrimaryEnabled = raw[MUTE_NON_PRIMARY_KEY];
    }
  } catch (_) {}
}

async function persistCustomLayouts() {
  try {
    await api.storage?.local?.set({ [CUSTOM_LAYOUTS_KEY]: customLayouts });
  } catch (_) {}
}

async function persistDefaultLayout(val) {
  savedDefaultLayout = val;
  try {
    await api.storage?.local?.set({ [DEFAULT_LAYOUT_KEY]: val });
  } catch (_) {}
}

async function persistMuteNonPrimary(val) {
  muteNonPrimaryEnabled = Boolean(val);
  try {
    await api.storage?.local?.set({ [MUTE_NON_PRIMARY_KEY]: muteNonPrimaryEnabled });
  } catch (_) {}
}

function refreshLayoutSelectors() {
  if (!layoutSelect) return;
  const currentVal = layoutSelect.value;
  const builtInOptions = [
    { value: "hero-stack", label: "Hero + 2 Sec + 3 Tert (16:9)" },
    { value: "2x2", label: "2x2 Grid" },
    { value: "1x2", label: "1x2 Side-by-Side" },
    { value: "2x1", label: "2x1 Stacked" },
    { value: "3x3", label: "3x3 Grid" },
    { value: "hero-left", label: "Hero Left" },
    { value: "hero-top", label: "Hero Top" }
  ];

  const customNames = Object.keys(customLayouts).sort((a, b) => a.localeCompare(b));
  layoutSelect.innerHTML = "";
  builtInOptions.forEach((opt) => {
    const o = document.createElement("option");
    o.value = opt.value;
    o.textContent = opt.label;
    layoutSelect.appendChild(o);
  });

  customNames.forEach((name) => {
    const o = document.createElement("option");
    o.value = `custom:${name}`;
    o.textContent = `★ ${name}`;
    layoutSelect.appendChild(o);
  });

  const validValues = new Set(Array.from(layoutSelect.options).map((o) => o.value));
  layoutSelect.value = validValues.has(currentVal) ? currentVal : "hero-stack";

  const defaultSelect = document.getElementById("default-layout-select");
  if (defaultSelect) {
    defaultSelect.innerHTML = "";
    builtInOptions.forEach((opt) => {
      const o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.label;
      defaultSelect.appendChild(o);
    });
    customNames.forEach((name) => {
      const o = document.createElement("option");
      o.value = `custom:${name}`;
      o.textContent = `★ ${name}`;
      defaultSelect.appendChild(o);
    });
    defaultSelect.value = validValues.has(savedDefaultLayout) ? savedDefaultLayout : "hero-stack";
  }

  const listEl = document.getElementById("saved-layouts-list");
  if (listEl) {
    listEl.innerHTML = "";
    if (!customNames.length) {
      const empty = document.createElement("div");
      empty.className = "pane-meta";
      empty.textContent = "No custom layouts saved yet.";
      listEl.appendChild(empty);
    } else {
      customNames.forEach((name) => {
        const row = document.createElement("div");
        row.className = "saved-layout-item";

        const titleSpan = document.createElement("span");
        titleSpan.className = "saved-layout-item-name";
        titleSpan.textContent = name;

        const actions = document.createElement("div");
        actions.className = "saved-layout-actions";

        const loadBtn = document.createElement("button");
        loadBtn.type = "button";
        loadBtn.textContent = "Load";
        loadBtn.onclick = async () => {
          layoutSelect.value = `custom:${name}`;
          await applySelectedLayout(`custom:${name}`);
        };

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.textContent = "✕";
        delBtn.title = "Delete custom layout";
        delBtn.onclick = async () => {
          delete customLayouts[name];
          await persistCustomLayouts();
          if (savedDefaultLayout === `custom:${name}`) {
            await persistDefaultLayout("hero-stack");
          }
          if (layoutSelect.value === `custom:${name}`) {
            layoutSelect.value = "hero-stack";
            await applySelectedLayout("hero-stack");
          }
          refreshLayoutSelectors();
        };

        actions.append(loadBtn, delBtn);
        row.append(titleSpan, actions);
        listEl.appendChild(row);
      });
    }
  }
}

async function applySelectedLayout(val) {
  customColRatios = null;
  customRowSplits.clear();

  if (val.startsWith("custom:")) {
    const name = val.slice("custom:".length);
    const def = customLayouts[name];
    if (def && Array.isArray(def.tiers) && def.tiers.length > 0) {
      gridContainer.className = "layout-hero-stack";
      panes = def.tiers.map((tier, idx) => {
        const existing = panes[idx];
        return existing
          ? { ...existing, id: idx, tier }
          : makeEmptyPane(idx, tier);
      });
      if (Array.isArray(def.colRatios)) {
        customColRatios = def.colRatios.slice();
      }
      if (def.rowSplits && typeof def.rowSplits === "object") {
        customRowSplits = new Map(Object.entries(def.rowSplits));
      }
      reindexPanes();
      updatePromoteDropdowns();
      applyMuteNonPrimaryPolicy();
      renderGrid();
      await syncTileWindows({ raisePaneWindows: true });
      return;
    }
  }

  gridContainer.className = `layout-${val}`;
  gridContainer.style.gridTemplateColumns = "";
  gridContainer.style.gridTemplateRows = "";

  const requiredCount =
    val === "3x3" ? 9 :
    val === "hero-stack" ? 6 :
    (val === "1x2" || val === "2x1") ? 2 : 4;

  const assignedTiers = getDefaultTiersForLayout(val, Math.max(panes.length, requiredCount));
  panes = panes.map((pane, idx) => ({
    ...pane,
    id: idx,
    tier: assignedTiers[idx] || "secondary"
  }));
  while (panes.length < requiredCount) {
    insertBalancedPane();
  }
  reindexPanes();
  updatePromoteDropdowns();
  applyMuteNonPrimaryPolicy();
  renderGrid();
  await syncTileWindows({ raisePaneWindows: true });
}

function addPaneToColumn(targetTier) {
  const validTier = ["hero", "secondary", "tertiary"].includes(targetTier) ? targetTier : "secondary";
  const newPane = makeEmptyPane(panes.length, validTier);
  const tierOrder = { hero: 0, secondary: 1, tertiary: 2 };
  const targetRank = tierOrder[validTier];
  let insertAt = panes.length;
  for (let i = 0; i < panes.length; i++) {
    const r = tierOrder[panes[i].tier] ?? 1;
    if (r > targetRank) {
      insertAt = i;
      break;
    }
  }
  panes.splice(insertAt, 0, newPane);
  customColRatios = null;
  customRowSplits.clear();
  reindexPanes();
  updatePromoteDropdowns();
  applyMuteNonPrimaryPolicy();
  renderGrid();
}

function closeAllMenus() {
  document.querySelectorAll(".menu-popover").forEach((pop) => {
    pop.hidden = true;
  });
  document.querySelectorAll(".menu-trigger").forEach((btn) => {
    btn.setAttribute("aria-expanded", "false");
  });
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

  layoutSelect.onchange = async (e) => applySelectedLayout(e.target.value);

  if (reflowToggle) {
    reflowToggle.onchange = async () => {
      await syncTileWindows({ raisePaneWindows: true });
    };
  }

  document.getElementById("btn-add-pane").onclick = async () => {
    insertBalancedPane();
    updatePromoteDropdowns();
    renderGrid();
    await syncTileWindows();
  };

  document.getElementById("btn-remove-pane").onclick = async () => {
    if (panes.length > 1) {
      const removed = removeBalancedPane();
      updatePromoteDropdowns();
      renderGrid();
      if (removed?.tabId) {
        await api.runtime.sendMessage({ type: "UNMAXIMIZE_TAB", tabId: removed.tabId }).catch(() => {});
      }
      await syncTileWindows({ reflowOverride: true, raisePaneWindows: true });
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
    await api.runtime.sendMessage({ type: "RESTORE_LAYOUT" }).catch(() => null);
    panes.forEach((pane, idx) => {
      panes[idx] = makeEmptyPane(idx, pane.tier);
    });
    renderGrid();
    await notifyActiveLayoutTabs();
  };

  document.getElementById("btn-close-modal").onclick = () => modal.close();

  let allMaximizedState = false;
  document.getElementById("btn-toggle-maximize-all")?.addEventListener("click", async () => {
    allMaximizedState = !allMaximizedState;
    panes.forEach((p) => {
      if (p.tabId) p.maximized = allMaximizedState;
    });
    renderGrid();
    const btn = document.getElementById("btn-toggle-maximize-all");
    if (btn) {
      btn.textContent = allMaximizedState ? "🗗 Unmax All" : "⛶ Max All";
    }
    const entries = panes
      .map((p, idx) => p.tabId ? ({
        tabId: p.tabId,
        overlay: {
          paneIndex: idx,
          promoteTargets,
          paneCount: panes.length,
          muted: Boolean(p.muted),
          volume: typeof p.volume === "number" ? p.volume : (p.muted ? 0 : 1)
        }
      }) : null)
      .filter(Boolean);
    await api.runtime.sendMessage({
      type: "SET_MAXIMIZE_ALL",
      enabled: allMaximizedState,
      entries
    }).catch(() => {});
  });


  const menuPairs = [
    ["btn-menu-panes", "menu-panes"],
    ["btn-menu-layouts", "menu-layouts"],
    ["btn-menu-session", "menu-session"]
  ];
  menuPairs.forEach(([btnId, popId]) => {
    const trigger = document.getElementById(btnId);
    const popover = document.getElementById(popId);
    if (!trigger || !popover) return;
    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = popover.hidden;
      closeAllMenus();
      popover.hidden = !willOpen;
      trigger.setAttribute("aria-expanded", String(willOpen));
    });
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".menu-wrap")) {
      closeAllMenus();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAllMenus();
    }
  });

  document.getElementById("btn-add-col-hero")?.addEventListener("click", async () => {
    addPaneToColumn("hero");
    await syncTileWindows({ raisePaneWindows: true });
  });
  document.getElementById("btn-add-col-secondary")?.addEventListener("click", async () => {
    addPaneToColumn("secondary");
    await syncTileWindows({ raisePaneWindows: true });
  });
  document.getElementById("btn-add-col-tertiary")?.addEventListener("click", async () => {
    addPaneToColumn("tertiary");
    await syncTileWindows({ raisePaneWindows: true });
  });

  document.getElementById("btn-save-custom-layout")?.addEventListener("click", async () => {
    const input = document.getElementById("custom-layout-name");
    const rawName = (input?.value || "").trim();
    if (!rawName) return;
    customLayouts[rawName] = {
      tiers: panes.map((p) => p.tier || "secondary"),
      colRatios: Array.isArray(customColRatios) ? customColRatios.slice() : null,
      rowSplits: Object.fromEntries(customRowSplits.entries())
    };
    await persistCustomLayouts();
    refreshLayoutSelectors();
    layoutSelect.value = `custom:${rawName}`;
    if (input) input.value = "";
  });

  document.getElementById("btn-set-default-layout")?.addEventListener("click", async () => {
    const defaultSelect = document.getElementById("default-layout-select");
    if (!defaultSelect?.value) return;
    await persistDefaultLayout(defaultSelect.value);
    refreshLayoutSelectors();
  });

  document.getElementById("btn-play-pause-all")?.addEventListener("click", () => {
    const activePanes = panes.filter((p) => Boolean(p.tabId));
    const tabIds = activePanes.map((p) => p.tabId);
    if (!tabIds.length) return;
    const anyPlaying = activePanes.some((p) => !p.paused);
    const action = anyPlaying ? "pause" : "play";
    const nextPaused = action === "pause";
    activePanes.forEach((p) => {
      p.paused = nextPaused;
    });
    const btn = document.getElementById("btn-play-pause-all");
    if (btn) {
      btn.textContent = nextPaused ? "▶ Play All" : "⏸ Pause All";
    }
    renderGrid();
    api.runtime.sendMessage({ type: "TOGGLE_PLAY_PAUSE_ALL", tabIds, action }).catch(() => {});
  });

  const muteNonPrimaryEl = document.getElementById("mute-except-primary-toggle");
  if (muteNonPrimaryEl) {
    muteNonPrimaryEl.checked = muteNonPrimaryEnabled;
    muteNonPrimaryEl.onchange = async () => {
      await persistMuteNonPrimary(muteNonPrimaryEl.checked);
      if (muteNonPrimaryEl.checked) {
        applyMuteNonPrimaryPolicy();
        renderGrid();
      }
    };
  }
}

init();