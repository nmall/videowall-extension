const api = globalThis.browser ?? globalThis.chrome;

let activeLayoutTabIds = new Set();
let controllerTabId = null;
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
  const wins = await api.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  windowCache = {
    windows: Array.isArray(wins) ? wins : [],
    fetchedAt: now
  };
  return windowCache.windows.map((w) => ({ ...w }));
}

api.action.onClicked.addListener(async (tab) => {
  const windowId = tab?.windowId;
  const baseUrl = api.runtime.getURL("grid.html");
  const url = windowId != null ? `${baseUrl}?controllerWindowId=${windowId}` : baseUrl;
  const created = await api.tabs.create({ url, windowId });
  if (created?.id != null) {
    controllerTabId = created.id;
  }
});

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

async function setTabMaximizedState(tabId, enabled, overlay = null) {
  const ok = await ensureContentScript(tabId, true);
  if (!ok) return;
  await api.tabs.sendMessage(tabId, {
    type: "SET_MAXIMIZED",
    enabled: Boolean(enabled),
    overlay
  }).catch(() => {});
}

async function syncMaximizedTabs(nextActiveTabIds) {
  const nextSet = new Set(nextActiveTabIds.filter((id) => id != null));

  for (const prevId of activeLayoutTabIds) {
    if (!nextSet.has(prevId)) {
      await setTabMaximizedState(prevId, false);
    }
  }

  for (const tabId of nextSet) {
    await setTabMaximizedState(tabId, true);
  }

  activeLayoutTabIds = nextSet;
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

function computeSlotRects(count, layout, area) {
  const leftBase = area.left ?? 0;
  const topBase = area.top ?? 0;
  const w = Math.max(640, area.width ?? 1280);
  const h = Math.max(480, area.height ?? 800);

  if (count <= 0) return [];
  if (count === 1) {
    return [{ left: leftBase, top: topBase, width: w, height: h }];
  }

  if (layout === "1x2") {
    const cw = Math.floor(w / 2);
    return [
      { left: leftBase, top: topBase, width: cw, height: h },
      { left: leftBase + cw, top: topBase, width: w - cw, height: h }
    ];
  }

  if (layout === "2x1") {
    const ch = Math.floor(h / 2);
    return [
      { left: leftBase, top: topBase, width: w, height: ch },
      { left: leftBase, top: topBase + ch, width: w, height: h - ch }
    ];
  }

  if (layout === "hero-left" && count >= 2) {
    const mainW = Math.floor(w * 0.65);
    const sideW = w - mainW;
    const sideCount = count - 1;
    const sideH = Math.floor(h / sideCount);
    const rects = [{ left: leftBase, top: topBase, width: mainW, height: h }];
    for (let i = 0; i < sideCount; i++) {
      rects.push({
        left: leftBase + mainW,
        top: topBase + i * sideH,
        width: sideW,
        height: i === sideCount - 1 ? h - i * sideH : sideH
      });
    }
    return rects;
  }

  if (layout === "hero-top" && count >= 2) {
    const mainH = Math.floor(h * 0.65);
    const botH = h - mainH;
    const botCount = count - 1;
    const botW = Math.floor(w / botCount);
    const rects = [{ left: leftBase, top: topBase, width: w, height: mainH }];
    for (let i = 0; i < botCount; i++) {
      rects.push({
        left: leftBase + i * botW,
        top: topBase + mainH,
        width: i === botCount - 1 ? w - i * botW : botW,
        height: botH
      });
    }
    return rects;
  }

  const cols = layout === "3x3" ? 3 : Math.ceil(Math.sqrt(count));
  const rows = layout === "3x3" ? 3 : Math.ceil(count / cols);
  const cw = Math.floor(w / cols);
  const ch = Math.floor(h / rows);
  const rects = [];

  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    rects.push({
      left: leftBase + c * cw,
      top: topBase + r * ch,
      width: c === cols - 1 ? w - c * cw : cw,
      height: r === rows - 1 ? h - r * ch : ch
    });
  }
  return rects;
}

async function bringTabAndWindowToFront(tabId, winId) {
  try {
    await api.tabs.update(tabId, { active: true }).catch(() => {});
    if (winId != null) {
      await api.windows.update(winId, { focused: true }).catch(() => {});
    }
  } catch (_) {}
}

async function moveTabToWindowSlot(tabId, existingWindowId, rect, allWins, shouldBringToFront) {
  let tabInfo = null;
  try {
    tabInfo = await api.tabs.get(tabId);
  } catch (_) {
    return null;
  }

  let winId = existingWindowId ?? tabInfo.windowId;
  const winExists = allWins.some((w) => w.id === winId);

  if (!winExists) {
    const created = await api.windows.create({
      tabId,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      focused: Boolean(shouldBringToFront)
    });
    winId = created?.id ?? null;
    invalidateCaches();
    if (winId != null) {
      allWins.push({ id: winId, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    }
  } else {
    if (tabInfo.windowId !== winId) {
      await api.tabs.move(tabId, { windowId: winId, index: -1 }).catch(() => {});
    }
    await api.windows.update(winId, {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      ...(shouldBringToFront ? { focused: true } : {})
    }).catch(() => {});
  }

  if (shouldBringToFront) {
    await bringTabAndWindowToFront(tabId, winId);
  }

  return winId;
}

function runTilePanesSerialized(msg) {
  tilingPromise = tilingPromise.then(async () => {
    const refWin = msg.controllerWindowId != null
      ? await api.windows.get(msg.controllerWindowId).catch(() => null)
      : await api.windows.getCurrent().catch(() => null);

    const area = {
      left: 0,
      top: 0,
      width: screen?.availWidth || refWin?.width || 1280,
      height: screen?.availHeight || refWin?.height || 800
    };

    const activeSlots = msg.slots.filter((s) => s.tabId != null);
    const rects = computeSlotRects(activeSlots.length, msg.layout || "2x2", area);
    const allWins = await getCachedNormalWindows(Boolean(msg.forceRefreshWindows));
    const updated = [];
    const addedSet = new Set(Array.isArray(msg.addedTabIds) ? msg.addedTabIds : []);

    await syncMaximizedTabs(activeSlots.map((s) => s.tabId));

    for (let i = 0; i < activeSlots.length; i++) {
      const slot = activeSlots[i];
      const rect = rects[i];
      const isAdded = addedSet.has(slot.tabId);
      const winId = await moveTabToWindowSlot(slot.tabId, slot.windowId, rect, allWins, isAdded);
      await setTabMaximizedState(slot.tabId, true, slot.overlay || null);
      updated.push({
        paneIndex: slot.paneIndex,
        tabId: slot.tabId,
        windowId: winId
      });
    }

    if (msg.focusTabId) {
      try {
        const t = await api.tabs.get(msg.focusTabId);
        await bringTabAndWindowToFront(msg.focusTabId, t?.windowId ?? null);
      } catch (_) {}
    }

    return { slots: updated };
  });

  return tilingPromise;
}

api.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === "REGISTER_CONTROLLER_TAB" && sender?.tab?.id != null) {
    controllerTabId = sender.tab.id;
    return false;
  }

  if (msg.type === "PROMOTE_FROM_WINDOW" || msg.type === "WINDOW_AUDIO_CHANGED") {
    const payload = {
      ...msg,
      sourceTabId: sender?.tab?.id ?? null
    };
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

  if (msg.type === "FOCUS_TAB_WINDOW" && msg.tabId) {
    return (async () => {
      try {
        const t = await api.tabs.get(msg.tabId);
        await bringTabAndWindowToFront(msg.tabId, t?.windowId ?? null);
      } catch (_) {}
      return { ok: true };
    })();
  }

  if (msg.type === "SET_TAB_MUTE" && msg.tabId) {
    return (async () => {
      const muted = Boolean(msg.muted);
      await ensureContentScript(msg.tabId, true);

      await api.tabs.sendMessage(msg.tabId, {
        type: "SET_MUTE",
        muted
      }).catch(() => {});

      if (api.scripting?.executeScript) {
        await api.scripting.executeScript({
          target: { tabId: msg.tabId, allFrames: true },
          func: (shouldMute) => {
            const videos = document.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech");
            for (const v of videos) {
              if (v.tagName !== "VIDEO") continue;
              v.muted = shouldMute;
              if (!shouldMute && v.volume === 0) {
                v.volume = 1;
              }
            }
          },
          args: [muted]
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

  if (msg.type === "UNMAXIMIZE_TAB" && msg.tabId) {
    return (async () => {
      activeLayoutTabIds.delete(msg.tabId);
      await setTabMaximizedState(msg.tabId, false);
      return { ok: true };
    })();
  }

  return false;
});