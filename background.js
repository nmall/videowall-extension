const api = globalThis.browser ?? globalThis.chrome;

let activeLayoutTabIds = new Set();
let paneMaximizedTabIds = new Set();
let activePaneOverlays = new Map();
let layoutTabSnapshots = new Map();
let layoutWindowSnapshots = new Map();
let layoutWindowToPane = new Map();
const windowsClosingDuringTile = new Set();
let isRestoringLayout = false;
let controllerTabId = null;
let pendingLayoutCommands = [];
let tilingPromise = Promise.resolve();

const WINDOW_CACHE_TTL_MS = 5000;
const VIDEO_TABS_CACHE_TTL_MS = 5000;

let windowCache = {
  windows: null,
  fetchedAt: 0
};

let videoTabsCache = {
  tabs: null,
  fetchedAt: 0
};

function invalidateCaches() {
  windowCache = { windows: null, fetchedAt: 0 };
  videoTabsCache = { tabs: null, fetchedAt: 0 };
}

async function getCachedNormalWindows(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && Array.isArray(windowCache.windows) && now - windowCache.fetchedAt < WINDOW_CACHE_TTL_MS) {
    return windowCache.windows.map((w) => ({ ...w }));
  }
  const wins = await api.windows.getAll({ windowTypes: ["normal", "popup"] }).catch(() => []);
  windowCache = {
    windows: Array.isArray(wins) ? wins : [],
    fetchedAt: now
  };
  return windowCache.windows.map((w) => ({ ...w }));
}


const SNAPSHOT_STORAGE_KEY = "videowall.restoreSnapshots.v1";

function serializeRestoreState() {
  return {
    tabSnapshots: Array.from(layoutTabSnapshots.entries()),
    windowSnapshots: Array.from(layoutWindowSnapshots.entries()),
    windowToPane: Array.from(layoutWindowToPane.entries()),
    activeLayoutTabs: Array.from(activeLayoutTabIds)
  };
}

async function persistRestoreState() {
  if (!api.storage?.local) return;
  try {
    await api.storage.local.set({ [SNAPSHOT_STORAGE_KEY]: serializeRestoreState() });
  } catch (_) {}
}

async function hydrateRestoreStateIfNeeded() {
  if (layoutTabSnapshots.size > 0 || layoutWindowSnapshots.size > 0) return;
  if (!api.storage?.local) return;
  try {
    const stored = await api.storage.local.get(SNAPSHOT_STORAGE_KEY);
    const data = stored?.[SNAPSHOT_STORAGE_KEY];
    if (!data) return;
    if (Array.isArray(data.tabSnapshots)) {
      layoutTabSnapshots = new Map(data.tabSnapshots);
    }
    if (Array.isArray(data.windowSnapshots)) {
      layoutWindowSnapshots = new Map(data.windowSnapshots);
    }
    if (Array.isArray(data.windowToPane)) {
      layoutWindowToPane = new Map(data.windowToPane);
    }
    if (Array.isArray(data.activeLayoutTabs)) {
      activeLayoutTabIds = new Set(data.activeLayoutTabs);
    }
  } catch (_) {}
}

async function captureLayoutSnapshot(tabInfo) {
  await hydrateRestoreStateIfNeeded();
  if (!tabInfo?.id || layoutTabSnapshots.has(tabInfo.id)) return;
  const winId = tabInfo.windowId;
  // Never snapshot a pane popup window as an "original" window if we already manage it as a layout pane
  if (layoutWindowToPane.has(winId)) return;
  let windowSnapshot = layoutWindowSnapshots.get(winId);
  if (!windowSnapshot && winId != null) {
    const [winInfo, windowTabs] = await Promise.all([
      api.windows.get(winId).catch(() => null),
      api.tabs.query({ windowId: winId }).catch(() => [])
    ]);
    if (winInfo) {
      windowSnapshot = {
        type: winInfo.type || "normal",
        left: winInfo.left,
        top: winInfo.top,
        width: winInfo.width,
        height: winInfo.height,
        state: winInfo.state,
        focused: winInfo.focused,
        tabs: windowTabs.map((tab) => ({
          id: tab.id,
          index: tab.index,
          active: Boolean(tab.active),
          pinned: Boolean(tab.pinned)
        }))
      };
      layoutWindowSnapshots.set(winId, windowSnapshot);
    }
  }

  layoutTabSnapshots.set(tabInfo.id, {
    windowId: winId,
    index: tabInfo.index,
    active: Boolean(tabInfo.active),
    pinned: Boolean(tabInfo.pinned)
  });
  await persistRestoreState();
}

async function restoreLayoutState() {
  tilingPromise = tilingPromise.catch((error) => {
    console.error("[VideoWall] recovering tile queue before restore", error);
  }).then(async () => {
    isRestoringLayout = true;
    await hydrateRestoreStateIfNeeded();
    const tabSnapshots = Array.from(layoutTabSnapshots.entries());
    const paneWindowIds = Array.from(layoutWindowToPane.keys()).filter((id) => id != null);
    const windowIds = new Map();
    const temporaryTabIds = [];

    for (const winId of paneWindowIds) {
      windowsClosingDuringTile.add(winId);
    }

    try {
      const liveTabIds = new Set(
        [
          ...tabSnapshots.map(([id]) => id),
          ...Array.from(activeLayoutTabIds)
        ].filter((id) => id != null)
      );
      await Promise.all(Array.from(liveTabIds, (tabId) => setTabMaximizedState(tabId, false)));
      await Promise.all(tabSnapshots.map(([tabId]) => setTabMaximizedState(tabId, false)));

      for (const [originalWindowId, snapshot] of layoutWindowSnapshots) {
        const existing = await api.windows.get(originalWindowId).catch(() => null);
        if (existing) {
          windowIds.set(originalWindowId, originalWindowId);
          continue;
        }

        let seedTabId = null;
        for (const originalTab of snapshot.tabs || []) {
          if (await api.tabs.get(originalTab.id).catch(() => null)) {
            seedTabId = originalTab.id;
            break;
          }
        }
        if (seedTabId == null || !(await api.tabs.get(seedTabId).catch(() => null))) continue;
        const createOpts = {
          tabId: seedTabId,
          left: 0,
          top: 0,
          width: snapshot.width || 800,
          height: snapshot.height || 600,
          focused: false
        };
        if (snapshot.type === "popup") {
          createOpts.type = "popup";
        }
        const created = await api.windows.create(createOpts).catch(() => null);
        if (created?.id != null) {
          windowIds.set(originalWindowId, created.id);
        }
      }

      const currentWindowIds = new Set();
      for (const [originalWindowId, snapshot] of layoutWindowSnapshots) {
        const targetWindowId = windowIds.get(originalWindowId);
        for (const originalTab of snapshot.tabs || []) {
          const currentTab = await api.tabs.get(originalTab.id).catch(() => null);
          if (currentTab) currentWindowIds.add(currentTab.windowId);
        }
        if (targetWindowId != null) currentWindowIds.add(targetWindowId);
      }

      const temporaryTabs = await Promise.all(Array.from(currentWindowIds, (windowId) => api.tabs.create({
        windowId,
        url: "about:blank",
        active: false
      }).catch(() => null)));
      for (const temporaryTab of temporaryTabs) {
        if (temporaryTab?.id != null) temporaryTabIds.push(temporaryTab.id);
      }

      for (const [originalWindowId, snapshot] of layoutWindowSnapshots) {
        const targetWindowId = windowIds.get(originalWindowId);
        if (targetWindowId == null) continue;
        const originalTabs = [...(snapshot.tabs || [])].sort((a, b) => a.index - b.index);
        for (const originalTab of originalTabs) {
          const tabInfo = await api.tabs.get(originalTab.id).catch(() => null);
          if (!tabInfo) continue;
          if (tabInfo.windowId !== targetWindowId || tabInfo.index !== originalTab.index) {
            await api.tabs.move(originalTab.id, {
              windowId: targetWindowId,
              index: originalTab.index
            }).catch(() => {});
          }
          if (originalTab.pinned !== Boolean(tabInfo.pinned)) {
            await api.tabs.update(originalTab.id, { pinned: originalTab.pinned }).catch(() => {});
          }
        }
      }

      if (temporaryTabIds.length > 0) {
        await Promise.all(temporaryTabIds.map((tabId) => api.tabs.remove(tabId).catch(() => {})));
        temporaryTabIds.length = 0;
      }

      for (const [originalWindowId, snapshot] of layoutWindowSnapshots) {
        const targetWindowId = windowIds.get(originalWindowId);
        if (targetWindowId == null) continue;
        await api.windows.update(targetWindowId, { state: "normal" }).catch(() => {});
        await api.windows.update(targetWindowId, {
          left: 0,
          top: 0,
          width: snapshot.width,
          height: snapshot.height
        }).catch(() => {});
        if (snapshot.left !== 0 || snapshot.top !== 0) {
          await api.windows.update(targetWindowId, {
            left: snapshot.left,
            top: snapshot.top
          }).catch(() => {});
        }
        if (snapshot.state && snapshot.state !== "normal") {
          await api.windows.update(targetWindowId, { state: snapshot.state }).catch(() => {});
        }
      }

      for (const snapshot of layoutWindowSnapshots.values()) {
        const activeTab = (snapshot.tabs || []).find((tab) => tab.active);
        if (activeTab && (await api.tabs.get(activeTab.id).catch(() => null))) {
          await api.tabs.update(activeTab.id, { active: true }).catch(() => {});
        }
      }
      for (const [originalWindowId, snapshot] of layoutWindowSnapshots) {
        const targetWindowId = windowIds.get(originalWindowId);
        if (snapshot.focused && targetWindowId != null) {
          await api.windows.update(targetWindowId, { focused: true }).catch(() => {});
        }
      }

      // Close any leftover popup/pane windows that are not original restored windows
      const restoredTargetSet = new Set(windowIds.values());
      for (const winId of paneWindowIds) {
        if (restoredTargetSet.has(winId)) continue;
        const winInfo = await api.windows.get(winId).catch(() => null);
        if (winInfo) {
          const remainingTabs = await api.tabs.query({ windowId: winId }).catch(() => []);
          if (remainingTabs.length === 0 || winInfo.type === "popup") {
            await api.windows.remove(winId).catch(() => {});
          }
        }
      }
    } finally {
      if (temporaryTabIds.length > 0) {
        await Promise.all(temporaryTabIds.map((tabId) => api.tabs.remove(tabId).catch(() => {})));
      }
      for (const winId of paneWindowIds) {
        windowsClosingDuringTile.delete(winId);
      }
      layoutTabSnapshots.clear();
      layoutWindowSnapshots.clear();
      layoutWindowToPane.clear();
      if (api.storage?.local) {
        await api.storage.local.remove(SNAPSHOT_STORAGE_KEY).catch(() => {});
      }
      activeLayoutTabIds.clear();
      paneMaximizedTabIds.clear();
      activePaneOverlays.clear();
      invalidateCaches();
      isRestoringLayout = false;
    }

    return { ok: true };
  });
  return tilingPromise;
}

async function openOrFocusControllerTab(callerWindowId = null) {
  const baseUrl = api.runtime.getURL("grid.html");
  const existing = await findControllerTab(baseUrl);

  if (existing?.id != null) {
    await api.tabs.update(existing.id, { active: true }).catch(() => {});
    if (existing.windowId != null) {
      await api.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    api.tabs.sendMessage(existing.id, { type: "FLUSH_PENDING_COMMANDS" }).catch(() => {});
    return existing;
  }

  const url = callerWindowId != null
    ? `${baseUrl}?controllerWindowId=${callerWindowId}`
    : baseUrl;

  const createProps = { url };
  if (callerWindowId != null) {
    createProps.windowId = callerWindowId;
  }

  const created = await api.tabs.create(createProps);
  if (created?.id != null) {
    controllerTabId = created.id;
  }
  return created;
}

async function findControllerTab(baseUrl = api.runtime.getURL("grid.html")) {
  if (controllerTabId != null) {
    const knownTab = await api.tabs.get(controllerTabId).catch(() => null);
    if (knownTab?.url?.startsWith(baseUrl)) return knownTab;
    controllerTabId = null;
  }

  const tabs = await api.tabs.query({}).catch(() => []);
  const existing = tabs.find((tab) => tab.url?.startsWith(baseUrl)) || null;
  controllerTabId = existing?.id ?? null;
  return existing;
}

async function dispatchToController(msg) {
  const existing = await findControllerTab();
  if (existing?.id != null) {
    try {
      await api.tabs.sendMessage(existing.id, msg);
      return true;
    } catch (_) {}
  }

  pendingLayoutCommands.push(msg);
  await openOrFocusControllerTab(msg.callerWindowId ?? null);

  if (controllerTabId != null) {
    setTimeout(() => {
      api.tabs.sendMessage(controllerTabId, { type: "FLUSH_PENDING_COMMANDS" }).catch(() => {});
    }, 250);
  }
  return true;
}

async function ensureContentScript(tabId, skipIfPingOk = true) {
  if (skipIfPingOk) {
    try {
      await api.tabs.sendMessage(tabId, { type: "PING" });
      return true;
    } catch (_) {}
  }

  if (!api.scripting?.executeScript) return false;
  try {
    await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content-maximizer.js"]
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function setTabMaximizedState(tabId, enabled, overlay = null, active = enabled) {
  if (active) {
    activeLayoutTabIds.add(tabId);
  } else {
    activeLayoutTabIds.delete(tabId);
  }

  if (enabled) {
    paneMaximizedTabIds.add(tabId);
    if (overlay) {
      activePaneOverlays.set(tabId, overlay);
    } else if (!activePaneOverlays.has(tabId)) {
      activePaneOverlays.set(tabId, { muted: true, volume: 0 });
    }
  } else {
    paneMaximizedTabIds.delete(tabId);
  }
  if (!active) {
    activePaneOverlays.delete(tabId);
  }

  const effectiveOverlay = active
    ? (overlay || activePaneOverlays.get(tabId) || { muted: true, volume: 0 })
    : null;
  const message = {
    type: "SET_MAXIMIZED",
    enabled: Boolean(enabled),
    active: Boolean(active),
    overlay: effectiveOverlay
  };

  try {
    await api.tabs.sendMessage(tabId, message);
    return;
  } catch (_) {
    if (!active) return;
  }

  if (!await ensureContentScript(tabId, false)) return;
  await api.tabs.sendMessage(tabId, message).catch(() => {});
}

async function syncMaximizedTabs(nextActiveTabIds) {
  const nextSet = new Set(nextActiveTabIds.filter((id) => id != null));
  const removedTabIds = Array.from(activeLayoutTabIds).filter((tabId) => !nextSet.has(tabId));

  await Promise.all(removedTabIds.map((tabId) => setTabMaximizedState(tabId, false)));
  await Promise.all(Array.from(nextSet, (tabId) => {
    const shouldMaximize = paneMaximizedTabIds.has(tabId);
    const existingOverlay = activePaneOverlays.get(tabId) || { muted: true, volume: 0 };
    return setTabMaximizedState(tabId, shouldMaximize, existingOverlay, true);
  }));

  activeLayoutTabIds = nextSet;
}

if (api.tabs?.onUpdated) {
  api.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    if (tabId === controllerTabId && changeInfo.status === "complete") {
      api.tabs.sendMessage(controllerTabId, { type: "CONTROLLER_TAB_READY" }).catch(() => {});
      api.tabs.sendMessage(controllerTabId, { type: "FLUSH_PENDING_COMMANDS" }).catch(() => {});
      return;
    }

    if (!activeLayoutTabIds.has(tabId)) return;

    if (changeInfo.status === "complete" || changeInfo.url) {
      const overlay = activePaneOverlays.get(tabId) || { muted: true, volume: 0 };
      await ensureContentScript(tabId, false);
      await api.tabs.sendMessage(tabId, {
        type: "SET_MAXIMIZED",
        enabled: paneMaximizedTabIds.has(tabId),
        active: true,
        overlay
      }).catch(() => {});
    }
  });
}

if (api.windows?.onRemoved) {
  api.windows.onRemoved.addListener((windowId) => {
    invalidateCaches();
    if (isRestoringLayout || windowsClosingDuringTile.has(windowId)) return;
    const pane = layoutWindowToPane.get(windowId);
    if (!pane) return;

    layoutWindowToPane.delete(windowId);
    activeLayoutTabIds.delete(pane.tabId);
    paneMaximizedTabIds.delete(pane.tabId);
    activePaneOverlays.delete(pane.tabId);
    void persistRestoreState();

    const message = {
      type: "LAYOUT_WINDOW_CLOSED",
      windowId,
      paneIndex: pane.paneIndex,
      tabId: pane.tabId
    };
    if (controllerTabId != null) {
      api.tabs.sendMessage(controllerTabId, message).catch(() => {
        pendingLayoutCommands.push(message);
      });
    } else {
      pendingLayoutCommands.push(message);
    }
  });
}

async function checkSingleTabForVideo(tab) {
  if (!tab?.id || !tab?.url) return null;
  if (
    tab.url.startsWith("about:") ||
    tab.url.startsWith("moz-extension:") ||
    tab.url.startsWith("chrome:") ||
    tab.url.startsWith("edge:")
  ) {
    return null;
  }

  try {
    const res = await api.tabs.sendMessage(tab.id, { type: "CHECK_VIDEO" });
    if (res?.hasVideo) {
      return {
        tabId: tab.id,
        windowId: tab.windowId,
        title: tab.title || "Untitled Tab",
        url: tab.url,
        favIconUrl: tab.favIconUrl || ""
      };
    }
  } catch (_) {
    await ensureContentScript(tab.id, false);
    try {
      const res2 = await api.tabs.sendMessage(tab.id, { type: "CHECK_VIDEO" });
      if (res2?.hasVideo) {
        return {
          tabId: tab.id,
          windowId: tab.windowId,
          title: tab.title || "Untitled Tab",
          url: tab.url,
          favIconUrl: tab.favIconUrl || ""
        };
      }
    } catch (_) {}
  }

  if (api.scripting?.executeScript) {
    try {
      const frameResults = await api.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: () => document.querySelectorAll("video, video#chat-player_html5_api, .video-js video").length > 0
      });
      if (Array.isArray(frameResults) && frameResults.some((r) => Boolean(r?.result))) {
        return {
          tabId: tab.id,
          windowId: tab.windowId,
          title: tab.title || "Untitled Tab",
          url: tab.url,
          favIconUrl: tab.favIconUrl || ""
        };
      }
    } catch (_) {}
  }

  return null;
}

async function getCachedVideoTabs(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && Array.isArray(videoTabsCache.tabs) && now - videoTabsCache.fetchedAt < VIDEO_TABS_CACHE_TTL_MS) {
    return videoTabsCache.tabs.map((t) => ({ ...t }));
  }

  await getCachedNormalWindows(forceRefresh);
  const tabs = await api.tabs.query({});
  const checks = await Promise.all(tabs.map((tab) => checkSingleTabForVideo(tab)));
  const results = checks.filter(Boolean);

  videoTabsCache = {
    tabs: results,
    fetchedAt: Date.now()
  };

  return results.map((t) => ({ ...t }));
}

function clampRectToWorkarea(rect, workarea) {
  const minLeft = workarea.left ?? 0;
  const maxRight = minLeft + (workarea.width ?? 1280);
  const minTop = workarea.top ?? 0;
  const maxBottom = minTop + (workarea.height ?? 800);

  const left = Math.max(minLeft, Math.min(rect.left, maxRight - 160));
  const top = Math.max(minTop, rect.top);
  const width = Math.max(160, Math.min(rect.width, maxRight - left));
  const height = Math.max(120, Math.min(rect.height, maxBottom - top));

  return { left, top, width, height };
}

function scoreRectsFor16x9(rects, area, options = {}) {
  const TARGET_AR = 16 / 9;
  const totalArea = Math.max(1, (area.width ?? 1280) * (area.height ?? 800));
  let totalVideoArea = 0;
  let worstStretch = 1;
  let secStretchSum = 0;
  let secCount = 0;

  for (const r of rects) {
    const rw = Math.max(1, r.width);
    const rh = Math.max(1, r.height);
    const ar = rw / rh;
    const stretch = ar >= TARGET_AR ? ar / TARGET_AR : TARGET_AR / ar;
    if (stretch > worstStretch) worstStretch = stretch;

    if (r._tier === "secondary") {
      secStretchSum += stretch;
      secCount += 1;
    }

    const fitW = Math.min(rw, rh * TARGET_AR);
    const fitH = fitW / TARGET_AR;
    totalVideoArea += fitW * fitH;
  }

  const coverage = totalVideoArea / totalArea;
  const skinnyPenalty = worstStretch > 1.65 ? (worstStretch - 1.65) * 0.45 : 0;
  const avgSecStretch = secCount > 0 ? secStretchSum / secCount : 1;
  const secAspectBonus = options.prioritizeSecondary ? -Math.max(0, avgSecStretch - 1) * 0.25 : 0;
  return coverage - skinnyPenalty + secAspectBonus;
}

function buildHeroStackRects(slots, leftBase, topBase, w, h, area, heroShare = 0.50) {
  const heroSlots = slots.filter((s) => s.tier === "hero");
  const secSlots = slots.filter((s) => s.tier === "secondary");
  const tertSlots = slots.filter((s) => s.tier === "tertiary");

  const heroCount = heroSlots.length;
  const secCount = secSlots.length;
  const tertCount = tertSlots.length;
  const rectBySlot = new Map();

  // Strictly left-to-right column order: Hero (largest) | Secondary (medium, stacked top->bottom) | Tertiary (smallest, stacked top->bottom)
  const hasHero = heroCount > 0;
  const hasSec = secCount > 0;
  const hasTert = tertCount > 0;

  let heroTotalW = 0;
  let secTotalW = 0;
  let tertTotalW = 0;

  if (hasHero && hasSec && hasTert) {
    // 1,2,3 default: Hero ~50% width, Secondary ~28% width, Tertiary ~22% width (strictly decreasing left-to-right)
    const clampedHeroShare = Math.min(0.56, Math.max(0.44, heroShare));
    heroTotalW = Math.max(280, Math.min(w - 360, Math.round(w * clampedHeroShare)));
    const remW = Math.max(0, w - heroTotalW);
    secTotalW = Math.max(180, Math.round(remW * 0.56));
    tertTotalW = Math.max(140, remW - secTotalW);
  } else if (hasHero && hasSec) {
    const clampedHeroShare = Math.min(0.68, Math.max(0.52, heroShare + 0.08));
    heroTotalW = Math.max(280, Math.min(w - 200, Math.round(w * clampedHeroShare)));
    secTotalW = Math.max(0, w - heroTotalW);
  } else if (hasHero && hasTert) {
    const clampedHeroShare = Math.min(0.72, Math.max(0.58, heroShare + 0.12));
    heroTotalW = Math.max(280, Math.min(w - 160, Math.round(w * clampedHeroShare)));
    tertTotalW = Math.max(0, w - heroTotalW);
  } else if (hasHero) {
    heroTotalW = w;
  } else if (hasSec && hasTert) {
    secTotalW = Math.max(200, Math.round(w * 0.56));
    tertTotalW = Math.max(0, w - secTotalW);
  } else if (hasSec) {
    secTotalW = w;
  } else if (hasTert) {
    tertTotalW = w;
  }

  let curX = leftBase;

  if (hasHero && heroTotalW > 0) {
    const heroH = Math.floor(h / heroCount);
    heroSlots.forEach((slot, i) => {
      rectBySlot.set(slot, {
        left: curX,
        top: topBase + i * heroH,
        width: heroTotalW,
        height: i === heroCount - 1 ? h - i * heroH : heroH,
        _tier: "hero"
      });
    });
    curX += heroTotalW;
  }

  if (hasSec && secTotalW > 0) {
    const secH = Math.floor(h / secCount);
    secSlots.forEach((slot, i) => {
      rectBySlot.set(slot, {
        left: curX,
        top: topBase + i * secH,
        width: secTotalW,
        height: i === secCount - 1 ? h - i * secH : secH,
        _tier: "secondary"
      });
    });
    curX += secTotalW;
  }

  if (hasTert && tertTotalW > 0) {
    const tertH = Math.floor(h / tertCount);
    tertSlots.forEach((slot, i) => {
      rectBySlot.set(slot, {
        left: curX,
        top: topBase + i * tertH,
        width: tertTotalW,
        height: i === tertCount - 1 ? h - i * tertH : tertH,
        _tier: "tertiary"
      });
    });
  }

  return slots.map((slot) => {
    const raw = rectBySlot.get(slot) || { left: leftBase, top: topBase, width: 320, height: 180 };
    const clamped = clampRectToWorkarea(raw, area);
    if (raw._tier) clamped._tier = raw._tier;
    return clamped;
  });
}

function computeSlotRects(countOrSlots, layout, area, options = {}) {
  const slots = Array.isArray(countOrSlots)
    ? countOrSlots
    : Array.from({ length: Math.max(0, Number(countOrSlots) || 0) }, (_, idx) => ({
        paneIndex: idx,
        tier: layout === "hero-stack"
          ? (idx === 0 ? "hero" : idx <= 2 ? "secondary" : "tertiary")
          : (idx === 0 && (layout === "hero-left" || layout === "hero-top") ? "hero" : "secondary")
      }));

  const count = slots.length;
  const leftBase = area.left ?? 0;
  const topBase = area.top ?? 0;
  const w = Math.max(640, area.width ?? 1280);
  const h = Math.max(480, area.height ?? 800);

  if (count <= 0) return [];
  if (count === 1) {
    return [clampRectToWorkarea({ left: leftBase, top: topBase, width: w, height: h }, area)];
  }

  let rawRects = [];

  if (layout === "hero-stack") {
    const candidateShares = [0.38, 0.42, 0.46, 0.50, 0.54, 0.58, 0.62];
    let bestRects = null;
    let bestScore = -Infinity;

    for (const share of candidateShares) {
      const candidate = buildHeroStackRects(slots, leftBase, topBase, w, h, area, share);
      const score = scoreRectsFor16x9(candidate, area, {
        prioritizeSecondary: Boolean(options.reflow) || true
      });
      if (score > bestScore) {
        bestScore = score;
        bestRects = candidate;
      }
    }
    const chosen = bestRects || buildHeroStackRects(slots, leftBase, topBase, w, h, area, 0.52);
    return chosen.map(({ left, top, width, height }) => ({ left, top, width, height }));
  } else if (layout === "1x2") {
    const cw = Math.floor(w / 2);
    rawRects = [
      { left: leftBase, top: topBase, width: cw, height: h },
      { left: leftBase + cw, top: topBase, width: w - cw, height: h }
    ];
  } else if (layout === "2x1") {
    const ch = Math.floor(h / 2);
    rawRects = [
      { left: leftBase, top: topBase, width: w, height: ch },
      { left: leftBase, top: topBase + ch, width: w, height: h - ch }
    ];
  } else if (layout === "hero-left" && count >= 2) {
    const sideCount = count - 1;
    const idealSideW = Math.min(Math.floor(w * 0.52), Math.max(Math.floor(w * 0.35), Math.round((h / sideCount) * (16 / 9) * 0.72)));
    const mainW = Math.max(280, w - idealSideW);
    const sideW = w - mainW;
    const sideH = Math.floor(h / sideCount);

    rawRects = [{ left: leftBase, top: topBase, width: mainW, height: h }];
    for (let i = 0; i < sideCount; i++) {
      rawRects.push({
        left: leftBase + mainW,
        top: topBase + i * sideH,
        width: sideW,
        height: i === sideCount - 1 ? h - i * sideH : sideH
      });
    }
  } else if (layout === "hero-top" && count >= 2) {
    const botCount = count - 1;
    const botRows = botCount >= 4 ? 2 : 1;
    const mainShare = botRows === 2 ? 0.54 : 0.62;
    const mainH = Math.floor(h * mainShare);
    const botH = h - mainH;
    const botRowH = Math.floor(botH / botRows);

    rawRects = [{ left: leftBase, top: topBase, width: w, height: mainH }];
    for (let i = 0; i < botCount; i++) {
      const rowIdx = i % botRows;
      const colIdx = Math.floor(i / botRows);
      const colsInRow = Math.ceil((botCount - rowIdx) / botRows);
      const botW = Math.floor(w / colsInRow);
      rawRects.push({
        left: leftBase + colIdx * botW,
        top: topBase + mainH + rowIdx * botRowH,
        width: colIdx === colsInRow - 1 ? w - colIdx * botW : botW,
        height: rowIdx === botRows - 1 ? botH - rowIdx * botRowH : botRowH
      });
    }
  } else {
    const TARGET_AR = 16 / 9;
    let bestCols = layout === "3x3" ? 3 : Math.max(1, Math.round(Math.sqrt((count * w) / (h * TARGET_AR))));
    bestCols = Math.max(1, Math.min(count, bestCols));
    let bestRows = Math.ceil(count / bestCols);

    if (layout !== "3x3") {
      let bestScore = -Infinity;
      for (let c = 1; c <= count; c++) {
        const r = Math.ceil(count / c);
        const cellAr = (w / c) / (h / r);
        const stretch = cellAr >= TARGET_AR ? cellAr / TARGET_AR : TARGET_AR / cellAr;
        const emptySlots = c * r - count;
        const score = -stretch - emptySlots * 0.08;
        if (score > bestScore) {
          bestScore = score;
          bestCols = c;
          bestRows = r;
        }
      }
    }

    const ch = Math.floor(h / bestRows);
    for (let i = 0; i < count; i++) {
      const r = Math.floor(i / bestCols);
      const rowCount = Math.min(bestCols, count - r * bestCols);
      const rowWidth = Math.floor(w / rowCount);
      const c = i % bestCols;
      rawRects.push({
        left: leftBase + c * rowWidth,
        top: topBase + r * ch,
        width: c === rowCount - 1 ? w - c * rowWidth : rowWidth,
        height: r === bestRows - 1 ? h - r * ch : ch
      });
    }
  }

  return rawRects.map((r) => clampRectToWorkarea(r, area));
}

function isRectClose(win, rect, tolerance = 4) {
  if (!win) return false;
  return (
    Math.abs((win.left ?? 0) - rect.left) <= tolerance &&
    Math.abs((win.top ?? 0) - rect.top) <= tolerance &&
    Math.abs((win.width ?? 0) - rect.width) <= tolerance &&
    Math.abs((win.height ?? 0) - rect.height) <= tolerance
  );
}

async function bringTabAndWindowToFront(tabId, winId) {
  try {
    await api.tabs.update(tabId, { active: true }).catch(() => {});
    if (winId != null) {
      await api.windows.update(winId, { focused: true }).catch(() => {});
    }
  } catch (_) {}
}

async function moveTabToWindowSlot(tabId, existingWindowId, rect, allWins, knownTabInfo = null) {
  let tabInfo = knownTabInfo;
  if (!tabInfo) {
    try {
      tabInfo = await api.tabs.get(tabId);
    } catch (_) {
      return null;
    }
  }

  let winId = existingWindowId;
  const winObj = allWins.find((w) => w.id === winId) || null;

  if (winId == null || !winObj) {
    const created = await api.windows.create({
      tabId,
      type: "popup",
      left: 0,
      top: 0,
      width: rect.width,
      height: rect.height,
      focused: false
    });
    winId = created?.id ?? null;
    let placedWin = created;
    if (winId != null) {
      placedWin = await api.windows.update(winId, {
        left: 0,
        top: 0,
        width: rect.width,
        height: rect.height
      }).catch(() => created);
    }
    if (winId != null && (rect.left !== 0 || rect.top !== 0)) {
      placedWin = await api.windows.update(winId, {
        left: rect.left,
        top: rect.top
      }).catch(() => placedWin);
    }
    invalidateCaches();
    if (winId != null) {
      allWins.push({
        id: winId,
        left: placedWin?.left ?? rect.left,
        top: placedWin?.top ?? rect.top,
        width: placedWin?.width ?? rect.width,
        height: placedWin?.height ?? rect.height
      });
    }
  } else {
    if (tabInfo.windowId !== winId) {
      await api.tabs.move(tabId, { windowId: winId, index: -1 }).catch(() => {});
    }
    if (!isRectClose(winObj, rect)) {
      const updatedWin = await api.windows.update(winId, {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height
      }).catch(() => null);
      winObj.left = updatedWin?.left ?? rect.left;
      winObj.top = updatedWin?.top ?? rect.top;
      winObj.width = updatedWin?.width ?? rect.width;
      winObj.height = updatedWin?.height ?? rect.height;
    }
  }

  return winId;
}


function applyCustomColumnBoundaries(rects, slots, area, boundaries) {
  if (!Array.isArray(rects) || rects.length <= 1) return rects;
  const colRatios = boundaries.colRatios;
  const rowSplits = boundaries.rowSplits || {};
  const leftBase = area.left ?? 0;
  const topBase = area.top ?? 0;
  const w = Math.max(640, area.width ?? 1280);
  const h = Math.max(480, area.height ?? 800);

  // Map tiers to column indices in order: hero -> secondary -> tertiary
  const activeTiers = ["hero", "secondary", "tertiary"].filter((t) => slots.some((s) => s.tier === t));
  if (activeTiers.length !== colRatios.length) return rects;

  const colEdges = [leftBase];
  let acc = 0;
  for (let i = 0; i < colRatios.length; i++) {
    acc += colRatios[i];
    colEdges.push(leftBase + Math.round(w * Math.min(1, acc)));
  }
  colEdges[colEdges.length - 1] = leftBase + w;

  const byTier = new Map();
  slots.forEach((s, idx) => {
    const t = s.tier || "secondary";
    if (!byTier.has(t)) byTier.set(t, []);
    byTier.get(t).push(idx);
  });

  const nextRects = rects.map((r) => ({ ...r }));
  activeTiers.forEach((tier, cIdx) => {
    const indices = byTier.get(tier) || [];
    const x0 = colEdges[cIdx];
    const x1 = colEdges[cIdx + 1];
    const colW = Math.max(120, x1 - x0);
    const splitKey = `hero-stack:${tier}`;
    const rRatios = Array.isArray(rowSplits[splitKey]) && rowSplits[splitKey].length === indices.length
      ? rowSplits[splitKey]
      : indices.map(() => 1 / Math.max(1, indices.length));

    let yCursor = topBase;
    let rAcc = 0;
    indices.forEach((slotIdx, i) => {
      rAcc += rRatios[i];
      const yNext = i === indices.length - 1
        ? topBase + h
        : topBase + Math.round(h * Math.min(1, rAcc));
      const rowH = Math.max(80, yNext - yCursor);
      nextRects[slotIdx] = clampRectToWorkarea({
        left: x0,
        top: yCursor,
        width: colW,
        height: rowH
      }, area);
      yCursor = yNext;
    });
  });

  return nextRects;
}

function runTilePanesSerialized(msg) {
  tilingPromise = tilingPromise.catch((error) => {
    console.error("[VideoWall] recovering tile queue after failed pass", error);
  }).then(async () => {
    const layout = msg.layout || "hero-stack";
    const reflow = Boolean(msg.reflow);
    const totalPanes = Math.max(msg.totalPanes || msg.slots.length, 1);
    const activeSlots = msg.slots.filter((s) => s.tabId != null);
    let targetScreen = null;
    const referenceSlot = activeSlots.find((slot) => slot.paneIndex === 0) || activeSlots[0];
    if (referenceSlot?.tabId != null && api.scripting?.executeScript) {
      const screenResults = await api.scripting.executeScript({
        target: { tabId: referenceSlot.tabId },
        func: () => ({
          devicePixelRatio: window.devicePixelRatio,
          screen: {
            left: window.screen.availLeft,
            top: window.screen.availTop,
            width: window.screen.width,
            height: window.screen.height,
            availWidth: window.screen.availWidth,
            availHeight: window.screen.availHeight
          },
          window: {
            screenX: window.screenX,
            screenY: window.screenY,
            outerWidth: window.outerWidth,
            outerHeight: window.outerHeight
          }
        })
      }).catch(() => []);
      targetScreen = screenResults?.[0]?.result ?? null;
    }
    const targetBounds = targetScreen?.screen;
    const hasTargetBounds = Number.isFinite(targetBounds?.width) && targetBounds.width > 0 &&
      Number.isFinite(targetBounds?.height) && targetBounds.height > 0;
    const areaSource = hasTargetBounds ? "target-pane-screen" : "background-screen";
    const area = hasTargetBounds
      ? {
          left: targetBounds.left ?? 0,
          top: targetBounds.top ?? 0,
          width: targetBounds.availWidth || targetBounds.width,
          height: targetBounds.height
        }
      : {
          left: typeof screen?.availLeft === "number" ? screen.availLeft : 0,
          top: typeof screen?.availTop === "number" ? screen.availTop : 0,
          width: screen?.availWidth || 1280,
          height: screen?.availHeight || 800
        };
    const layoutPaneCount = reflow ? Math.max(activeSlots.length, 1) : totalPanes;

    const allGridSlots = msg.slots.slice(0, layoutPaneCount);
    let fullRects = computeSlotRects(allGridSlots, layout, area, { reflow });
    let flowedRects = computeSlotRects(activeSlots, layout, area, { reflow });
    if (msg.customBoundaries && Array.isArray(msg.customBoundaries.colRatios) && msg.customBoundaries.colRatios.length >= 2) {
      fullRects = applyCustomColumnBoundaries(fullRects, allGridSlots, area, msg.customBoundaries);
      flowedRects = applyCustomColumnBoundaries(flowedRects, activeSlots, area, msg.customBoundaries);
    }

    const allWins = await getCachedNormalWindows(Boolean(msg.forceRefreshWindows));
    const updated = [];
    const geometry = [];
    const addedSet = new Set(Array.isArray(msg.addedTabIds) ? msg.addedTabIds : []);
    const sourceWindowIds = new Set();
    const tabInfos = await Promise.all(activeSlots.map((slot) => api.tabs.get(slot.tabId).catch(() => null)));
    await hydrateRestoreStateIfNeeded();
    for (const tabInfo of tabInfos) {
      await captureLayoutSnapshot(tabInfo);
    }

    for (const slot of activeSlots) {
      activePaneOverlays.set(slot.tabId, slot.overlay || { muted: true, volume: 0 });
    }
    await syncMaximizedTabs(activeSlots.map((s) => s.tabId));

    for (let i = 0; i < activeSlots.length; i++) {
      const tabInfo = tabInfos[i];
      const targetWindowId = activeSlots[i].windowId;
      if (tabInfo && (targetWindowId == null || tabInfo.windowId !== targetWindowId)) {
        sourceWindowIds.add(tabInfo.windowId);
      }
    }

    for (const windowId of sourceWindowIds) {
      windowsClosingDuringTile.add(windowId);
    }

    const temporaryTabIds = [];
    try {
      const temporaryTabs = await Promise.all(Array.from(sourceWindowIds, (windowId) => api.tabs.create({
        windowId,
        url: "about:blank",
        active: false
      }).catch(() => null)));
      for (const temporaryTab of temporaryTabs) {
        if (temporaryTab?.id != null) {
          temporaryTabIds.push(temporaryTab.id);
        }
      }

      for (let i = 0; i < activeSlots.length; i++) {
        const slot = activeSlots[i];
        const slotIdx = typeof slot.paneIndex === "number" ? slot.paneIndex : i;
        const rect = reflow
          ? flowedRects[i]
          : (fullRects[slotIdx] || fullRects[fullRects.length - 1]);

        const winId = await moveTabToWindowSlot(slot.tabId, slot.windowId, rect, allWins, tabInfos[i]);
        const placedWindow = winId != null
          ? await api.windows.get(winId).catch(() => null)
          : null;
        geometry.push({
          paneIndex: slot.paneIndex,
          windowId: winId,
          target: rect,
          actual: placedWindow ? {
            left: placedWindow.left,
            top: placedWindow.top,
            width: placedWindow.width,
            height: placedWindow.height
          } : null
        });
        updated.push({
          paneIndex: slot.paneIndex,
          tabId: slot.tabId,
          windowId: winId
        });
      }
      layoutWindowToPane = new Map(updated
        .filter((entry) => entry.windowId != null)
        .map((entry) => [entry.windowId, { paneIndex: entry.paneIndex, tabId: entry.tabId }]));

      const activeWindowIds = new Set(updated.map((u) => u.windowId).filter((id) => id != null));
      for (const slot of msg.slots) {
        if (slot.tabId == null && slot.windowId != null && !activeWindowIds.has(slot.windowId)) {
          const orphanWin = await api.windows.get(slot.windowId).catch(() => null);
          const orphanTabs = await api.tabs.query({ windowId: slot.windowId }).catch(() => []);
          const realTabs = orphanTabs.filter((t) => !temporaryTabIds.includes(t.id));
          if (orphanWin && orphanWin.type === "popup" && realTabs.length === 0) {
            windowsClosingDuringTile.add(slot.windowId);
            await api.windows.remove(slot.windowId).catch(() => {});
            windowsClosingDuringTile.delete(slot.windowId);
          }
        }
      }
    } finally {
      if (temporaryTabIds.length > 0) {
        await Promise.all(temporaryTabIds.map((tabId) => api.tabs.remove(tabId).catch(() => {})));
      }
      for (const windowId of sourceWindowIds) {
        windowsClosingDuringTile.delete(windowId);
      }
    }

    if (msg.raisePaneWindows) {
      const raisedWindowIds = new Set();
      for (const entry of updated) {
        if (entry.windowId == null || raisedWindowIds.has(entry.windowId)) continue;
        raisedWindowIds.add(entry.windowId);
        await api.windows.update(entry.windowId, { focused: true }).catch(() => {});
      }
    }

    const focusTargetTabId = msg.focusTabId || (addedSet.size === 1 ? Array.from(addedSet)[0] : null);
    if (focusTargetTabId) {
      const targetEntry = updated.find((u) => u.tabId === focusTargetTabId);
      await bringTabAndWindowToFront(focusTargetTabId, targetEntry?.windowId ?? null);
    }

    return {
      slots: updated,
      geometry: {
        area,
        areaSource,
        targetScreen,
        layout,
        reflow,
        totalPanes,
        activePanes: activeSlots.length,
        layoutPanes: layoutPaneCount,
        entries: geometry
      }
    };
      setTimeout(() => {
        for (const s of activeSlots) {
          if (s.tabId != null) {
            api.tabs.sendMessage(s.tabId, { type: "REPAINT_VIDEO" }).catch(() => {});
          }
        }
      }, 120);
  });

  return tilingPromise;
}

api.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === "REGISTER_CONTROLLER_TAB" && sender?.tab?.id != null) {
    controllerTabId = sender.tab.id;
    return false;
  }

  if (msg.type === "OPEN_CONTROLLER_TAB") {
    return (async () => {
      await openOrFocusControllerTab(msg.callerWindowId ?? null);
      return { ok: true };
    })();
  }

  if (msg.type === "ADD_TAB_TO_LAYOUT") {
    return (async () => {
      await dispatchToController(msg);
      return { ok: true };
    })();
  }

  if (msg.type === "GET_PENDING_COMMANDS") {
    const cmds = pendingLayoutCommands.slice();
    pendingLayoutCommands = [];
    return Promise.resolve({ commands: cmds });
  }

  if (msg.type === "GET_LAYOUT_STATE") {
    return (async () => {
      const controller = await findControllerTab();
      if (controller?.id != null) {
        return api.tabs.sendMessage(controller.id, { type: "GET_LAYOUT_STATE" }).catch(() => ({
          paneCount: 6,
          occupiedPanes: []
        }));
      }
      return { paneCount: 6, occupiedPanes: [] };
    })();
  }

  if (
    msg.type === "PROMOTE_FROM_WINDOW" ||
    msg.type === "SOLO_PANE_FROM_WINDOW" ||
    msg.type === "WINDOW_AUDIO_CHANGED" ||
    msg.type === "TILE_WINDOWS_FROM_WINDOW" ||
    msg.type === "UNASSIGN_FROM_WINDOW"
  ) {
    const payload = {
      ...msg,
      sourceTabId: sender?.tab?.id ?? null
    };
    if (msg.type === "WINDOW_AUDIO_CHANGED" && sender?.tab?.id != null) {
      const prev = activePaneOverlays.get(sender.tab.id) || {};
      const rememberedVol = typeof msg.lastVolume === "number" && msg.lastVolume > 0
        ? msg.lastVolume
        : (!msg.muted && typeof msg.volume === "number" && msg.volume > 0
            ? msg.volume
            : (prev.lastVolume > 0 ? prev.lastVolume : 0.5));
      activePaneOverlays.set(sender.tab.id, {
        ...prev,
        muted: Boolean(msg.muted),
        volume: msg.muted ? 0 : rememberedVol,
        lastVolume: rememberedVol
      });
    }
    if (controllerTabId != null) {
      api.tabs.sendMessage(controllerTabId, payload).catch(() => {});
    } else {
      api.runtime.sendMessage(payload).catch(() => {});
    }
    return false;
  }

  if (msg.type === "GET_VIDEO_TABS") {
    return getCachedVideoTabs(Boolean(msg.forceRefresh));
  }

  if (msg.type === "SYNC_ACTIVE_LAYOUT" && Array.isArray(msg.activeTabIds)) {
    return (async () => {
      await syncMaximizedTabs(msg.activeTabIds);
      return { ok: true };
    })();
  }

  if (msg.type === "TILE_PANES" && Array.isArray(msg.slots)) {
    return runTilePanesSerialized(msg);
  }

  if (msg.type === "RESTORE_LAYOUT") {
    return restoreLayoutState();
  }

  if (msg.type === "FOCUS_TAB_WINDOW" && msg.tabId) {
    return (async () => {
      try {
        const t = await api.tabs.get(msg.tabId);
        await bringTabAndWindowToFront(msg.tabId, t?.windowId ?? null);
      } catch (_) {}
      return { ok: true };
    })();
  }

  if (msg.type === "TOGGLE_PLAY_PAUSE_ALL") {
    return (async () => {
      const tabIds = Array.isArray(msg.tabIds) ? msg.tabIds.filter(Boolean) : [];
      const forceAction = msg.action === "pause" || msg.action === "play" ? msg.action : null;

      for (const tabId of tabIds) {
        if (api.scripting?.executeScript) {
          try {
            await api.scripting.executeScript({
              target: { tabId, allFrames: true },
              func: (explicitAction) => {
                const videos = Array.from(
                  document.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech")
                ).filter((el) => el.tagName === "VIDEO");
                if (!videos.length) return false;
                const sorted = videos.slice().sort(
                  (a, b) => ((b.videoWidth || 0) * (b.videoHeight || 0)) - ((a.videoWidth || 0) * (a.videoHeight || 0))
                );
                const anchor = sorted[0] || videos[0];
                const shouldPause = explicitAction
                  ? (explicitAction === "pause")
                  : !anchor.paused;

                videos.forEach((v) => {
                  try {
                    if (shouldPause) {
                      v.dataset.vwUserPaused = "1";
                      v.pause();
                    } else {
                      delete v.dataset.vwUserPaused;
                      const p = v.play();
                      if (p && typeof p.catch === "function") p.catch(() => {});
                    }
                  } catch (_) {}
                });
                return true;
              },
              args: [forceAction]
            });
          } catch (_) {}
        }
        await api.tabs.sendMessage(tabId, {
          type: "TOGGLE_PLAY_PAUSE",
          action: forceAction
        }).catch(() => {});
      }
      return { ok: true };
    })();
  }

  if (msg.type === "SET_TAB_MUTE" && msg.tabId) {
    return (async () => {
      const muted = Boolean(msg.muted);
      const prev = activePaneOverlays.get(msg.tabId) || {};
      const rememberedVol = typeof msg.lastVolume === "number" && msg.lastVolume > 0
        ? Math.max(0.01, Math.min(1, msg.lastVolume))
        : (!muted && typeof msg.volume === "number" && msg.volume > 0
            ? Math.max(0.01, Math.min(1, msg.volume))
            : (prev.lastVolume > 0 ? prev.lastVolume : (prev.volume > 0 ? prev.volume : 0.5)));
      const nextVolume = muted ? 0 : rememberedVol;
      activePaneOverlays.set(msg.tabId, {
        ...prev,
        muted,
        volume: nextVolume,
        lastVolume: rememberedVol
      });

      if (!muted) {
        const tabInfo = await api.tabs.get(msg.tabId).catch(() => null);
        if (tabInfo?.mutedInfo?.muted) {
          await api.tabs.update(msg.tabId, { muted: false }).catch(() => {});
        }
      }

      await ensureContentScript(msg.tabId, true);

      await api.tabs.sendMessage(msg.tabId, {
        type: "SET_MUTE",
        muted,
        volume: nextVolume
      }).catch(() => {});

      if (api.scripting?.executeScript) {
        await api.scripting.executeScript({
          target: { tabId: msg.tabId, allFrames: true },
          func: (shouldMute, targetVol) => {
            const mediaEls = document.querySelectorAll("video, audio, video#chat-player_html5_api, .vjs-tech");
            for (const v of mediaEls) {
              if (v.tagName !== "VIDEO" && v.tagName !== "AUDIO") continue;
              const wasPlaying = v.tagName === "VIDEO" && !v.paused && !v.ended;
              v.muted = shouldMute;
              if (!shouldMute) {
                if (typeof targetVol === "number" && targetVol > 0) {
                  v.volume = Math.max(0.01, Math.min(1, targetVol));
                } else if (v.volume === 0) {
                  v.volume = 0.5;
                }
              }
              if (wasPlaying && v.paused) {
                const p = v.play();
                if (p && typeof p.catch === "function") p.catch(() => {});
              }
            }
          },
          args: [muted, nextVolume]
        }).catch(() => {});
      }

      return { ok: true };
    })();
  }

  if (msg.type === "RELOAD_TAB" && msg.tabId) {
    invalidateCaches();
    api.tabs.reload(msg.tabId).catch(() => {});
    return false;
  }

  if (msg.type === "SET_TAB_MAXIMIZED" && msg.tabId) {
    return (async () => {
      const enabled = Boolean(msg.enabled);
      if (enabled) {
        paneMaximizedTabIds.add(msg.tabId);
      } else {
        paneMaximizedTabIds.delete(msg.tabId);
      }
      await ensureContentScript(msg.tabId, true);
      const payload = {
        type: "SET_MAXIMIZED",
        active: true,
        enabled,
        overlay: msg.overlay
      };
      await api.tabs.sendMessage(msg.tabId, payload).catch(() => {});
      if (enabled) {
        setTimeout(() => {
          api.tabs.sendMessage(msg.tabId, payload).catch(() => {});
        }, 350);
      }
      return { ok: true, maximized: enabled };
    })();
  }

  if (msg.type === "SET_MAXIMIZE_ALL") {
    return (async () => {
      const entries = Array.isArray(msg.entries) ? msg.entries : [];
      const enabled = Boolean(msg.enabled);
      for (const entry of entries) {
        if (!entry?.tabId) continue;
        if (enabled) {
          paneMaximizedTabIds.add(entry.tabId);
        } else {
          paneMaximizedTabIds.delete(entry.tabId);
        }
        await ensureContentScript(entry.tabId, true);
        await api.tabs.sendMessage(entry.tabId, {
          type: "SET_MAXIMIZED",
          active: true,
          enabled,
          overlay: entry.overlay
        }).catch(() => {});
      }
      return { ok: true };
    })();
  }

  if (msg.type === "UNMAXIMIZE_TAB" && msg.tabId) {
    return (async () => {
      await setTabMaximizedState(msg.tabId, false);
      return { ok: true };
    })();
  }

  if (msg.type === "PANE_MAXIMIZE_CHANGED" && sender?.tab?.id != null) {
    const tabId = sender.tab.id;
    if (!activeLayoutTabIds.has(tabId)) return false;
    const nextMax = Boolean(msg.maximized);
    if (nextMax) {
      paneMaximizedTabIds.add(tabId);
    } else {
      paneMaximizedTabIds.delete(tabId);
    }
    const syncPayload = {
      type: "PANE_MAXIMIZE_SYNC",
      tabId,
      paneIndex: typeof msg.paneIndex === "number" ? msg.paneIndex : null,
      maximized: nextMax
    };
    if (controllerTabId != null) {
      api.tabs.sendMessage(controllerTabId, syncPayload).catch(() => {});
    } else {
      api.runtime.sendMessage(syncPayload).catch(() => {});
    }
    return Promise.resolve({ ok: true });
  }

  if (msg.type === "UNASSIGN_TAB" && msg.tabId) {
    return (async () => {
      const tabId = msg.tabId;
      await hydrateRestoreStateIfNeeded();
      await setTabMaximizedState(tabId, false).catch(() => {});
      activeLayoutTabIds.delete(tabId);
      paneMaximizedTabIds.delete(tabId);
      activePaneOverlays.delete(tabId);

      const snap = layoutTabSnapshots.get(tabId);
      const origWinSnap = snap?.windowId != null ? layoutWindowSnapshots.get(snap.windowId) : null;
      layoutTabSnapshots.delete(tabId);
      for (const [winId, pInfo] of Array.from(layoutWindowToPane.entries())) {
        if (pInfo?.tabId === tabId) {
          layoutWindowToPane.delete(winId);
        }
      }

      const tabInfo = await api.tabs.get(tabId).catch(() => null);
      if (tabInfo) {
        const oldWinId = tabInfo.windowId;
        let targetWinId = snap?.windowId ?? null;
        let recreatedWindow = false;
        if (targetWinId != null) {
          const targetWin = await api.windows.get(targetWinId).catch(() => null);
          if (!targetWin || targetWin.type === "popup") {
            targetWinId = null;
          }
        }
        if (targetWinId == null && origWinSnap) {
          const createOpts = {
            tabId,
            left: typeof origWinSnap.left === "number" ? origWinSnap.left : 0,
            top: typeof origWinSnap.top === "number" ? origWinSnap.top : 0,
            width: origWinSnap.width || 1000,
            height: origWinSnap.height || 750,
            focused: false
          };
          if (origWinSnap.type === "popup") createOpts.type = "popup";
          const createdWin = await api.windows.create(createOpts).catch(() => null);
          if (createdWin?.id != null) {
            targetWinId = createdWin.id;
            recreatedWindow = true;
            if (origWinSnap.state && origWinSnap.state !== "normal") {
              await api.windows.update(targetWinId, { state: origWinSnap.state }).catch(() => {});
            }
            if (snap?.windowId != null && snap.windowId !== targetWinId) {
              layoutWindowSnapshots.delete(snap.windowId);
              layoutWindowSnapshots.set(targetWinId, origWinSnap);
              for (const [otherTabId, otherSnap] of layoutTabSnapshots.entries()) {
                if (otherSnap?.windowId === snap.windowId) {
                  layoutTabSnapshots.set(otherTabId, { ...otherSnap, windowId: targetWinId });
                }
              }
            }
          }
        }
        if (targetWinId == null) {
          const normalWins = await getCachedNormalWindows(true).catch(() => []);
          const fallbackWin = normalWins.find((w) => w.id !== controllerWindowId);
          targetWinId = fallbackWin?.id ?? null;
        }
        if (!recreatedWindow && targetWinId != null && tabInfo.windowId !== targetWinId) {
          await api.tabs.move(tabId, {
            windowId: targetWinId,
            index: typeof snap?.index === "number" ? snap.index : -1
          }).catch(() => {});
        }
        if (snap?.pinned) {
          await api.tabs.update(tabId, { pinned: true }).catch(() => {});
        }
        if (oldWinId != null && oldWinId !== targetWinId) {
          const oldWin = await api.windows.get(oldWinId).catch(() => null);
          const remTabs = await api.tabs.query({ windowId: oldWinId }).catch(() => []);
          if (oldWin && oldWin.type === "popup" && remTabs.length === 0) {
            await api.windows.remove(oldWinId).catch(() => {});
          }
        }
        // Clean up windowSnapshot if no remaining tracked tabs belong to that window
        if (targetWinId != null) {
          const stillTrackedInWin = Array.from(layoutTabSnapshots.values()).some((s) => s?.windowId === targetWinId);
          if (!stillTrackedInWin) {
            layoutWindowSnapshots.delete(targetWinId);
          }
        }
      }

      await persistRestoreState().catch(() => {});
      invalidateCaches();
      await api.tabs.reload(tabId).catch(() => {});
      return { ok: true };
    })();
  }

  if (msg.type === "RELOAD_PANE_TAB" && (msg.tabId || sender?.tab?.id)) {
    return (async () => {
      const tabId = msg.tabId || sender?.tab?.id;
      invalidateCaches();
      await api.tabs.reload(tabId).catch(() => {});
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          api.tabs?.onUpdated?.removeListener?.(onUpd);
          resolve();
        };
        const onUpd = (updatedTabId, changeInfo) => {
          if (updatedTabId === tabId && changeInfo.status === "complete") {
            finish();
          }
        };
        const timer = setTimeout(finish, 2500);
        api.tabs?.onUpdated?.addListener?.(onUpd);
      });
      await ensureContentScript(tabId, true).catch(() => {});
      const overlay = activePaneOverlays.get(tabId) || { muted: true, volume: 0 };
      const shouldMax = paneMaximizedTabIds.has(tabId);
      await api.tabs.sendMessage(tabId, {
        type: "SET_MAXIMIZED",
        active: true,
        enabled: shouldMax,
        overlay
      }).catch(() => {});
      return { ok: true };
    })();
  }

  return false;
});

if (api.tabs?.onRemoved) {
  api.tabs.onRemoved.addListener((tabId) => {
    invalidateCaches();
    activeLayoutTabIds.delete(tabId);
    paneMaximizedTabIds.delete(tabId);
    activePaneOverlays.delete(tabId);
    layoutTabSnapshots.delete(tabId);
    for (const [winId, pInfo] of Array.from(layoutWindowToPane.entries())) {
      if (pInfo?.tabId === tabId) {
        layoutWindowToPane.delete(winId);
      }
    }
    void persistRestoreState().catch(() => {});

    const message = {
      type: "LAYOUT_TAB_CLOSED",
      tabId
    };
    if (controllerTabId != null) {
      api.tabs.sendMessage(controllerTabId, message).catch(() => {
        pendingLayoutCommands.push(message);
      });
    } else {
      pendingLayoutCommands.push(message);
    }
  });
}
