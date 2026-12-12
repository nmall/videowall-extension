const api = globalThis.browser ?? globalThis.chrome;

let activeLayoutTabIds = new Set();
let activePaneOverlays = new Map();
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
  const wins = await api.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  windowCache = {
    windows: Array.isArray(wins) ? wins : [],
    fetchedAt: now
  };
  return windowCache.windows.map((w) => ({ ...w }));
}

async function openOrFocusControllerTab(callerWindowId = null) {
  const baseUrl = api.runtime.getURL("grid.html");

  if (controllerTabId != null) {
    try {
      const existing = await api.tabs.get(controllerTabId);
      if (existing?.id != null) {
        await api.tabs.update(existing.id, { active: true }).catch(() => {});
        if (existing.windowId != null) {
          await api.windows.update(existing.windowId, { focused: true }).catch(() => {});
        }
        api.tabs.sendMessage(existing.id, { type: "FLUSH_PENDING_COMMANDS" }).catch(() => {});
        return existing;
      }
    } catch (_) {
      controllerTabId = null;
    }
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

async function dispatchToController(msg) {
  if (controllerTabId != null) {
    try {
      await api.tabs.sendMessage(controllerTabId, msg);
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

async function setTabMaximizedState(tabId, enabled, overlay = null) {
  if (enabled) {
    activeLayoutTabIds.add(tabId);
    if (overlay) {
      activePaneOverlays.set(tabId, overlay);
    } else if (!activePaneOverlays.has(tabId)) {
      activePaneOverlays.set(tabId, { muted: true, volume: 0 });
    }
  } else {
    activeLayoutTabIds.delete(tabId);
    activePaneOverlays.delete(tabId);
  }

  const effectiveOverlay = enabled
    ? (overlay || activePaneOverlays.get(tabId) || { muted: true, volume: 0 })
    : null;
  const message = {
    type: "SET_MAXIMIZED",
    enabled: Boolean(enabled),
    overlay: effectiveOverlay
  };

  try {
    await api.tabs.sendMessage(tabId, message);
    return;
  } catch (_) {
    if (!enabled) return;
  }

  if (!await ensureContentScript(tabId, false)) return;
  await api.tabs.sendMessage(tabId, message).catch(() => {});
}

async function syncMaximizedTabs(nextActiveTabIds) {
  const nextSet = new Set(nextActiveTabIds.filter((id) => id != null));
  const removedTabIds = Array.from(activeLayoutTabIds).filter((tabId) => !nextSet.has(tabId));

  await Promise.all(removedTabIds.map((tabId) => setTabMaximizedState(tabId, false)));
  await Promise.all(Array.from(nextSet, (tabId) => {
    const existingOverlay = activePaneOverlays.get(tabId) || { muted: true, volume: 0 };
    return setTabMaximizedState(tabId, true, existingOverlay);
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
        enabled: true,
        overlay
      }).catch(() => {});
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

function computeSlotRects(count, layout, area) {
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
    const heroW = Math.min(w - 200, Math.max(Math.floor(w * 0.56), Math.floor(h * (16 / 9) * 0.65)));
    const remW = Math.max(240, w - heroW);
    const secW = count === 2 ? remW : Math.floor(remW * 0.56);
    const tertW = Math.max(120, remW - secW);

    rawRects.push({ left: leftBase, top: topBase, width: heroW, height: h });

    if (count >= 2) {
      const secCount = Math.min(2, count - 1);
      const secH = Math.floor(h / secCount);
      for (let i = 0; i < secCount; i++) {
        rawRects.push({
          left: leftBase + heroW,
          top: topBase + i * secH,
          width: secW,
          height: i === secCount - 1 ? h - i * secH : secH
        });
      }
    }

    if (count >= 4) {
      const tertCount = Math.min(3, count - 3);
      const tertH = Math.floor(h / tertCount);
      for (let i = 0; i < tertCount; i++) {
        rawRects.push({
          left: leftBase + heroW + secW,
          top: topBase + i * tertH,
          width: tertW,
          height: i === tertCount - 1 ? h - i * tertH : tertH
        });
      }
    } else if (count === 3) {
      rawRects[1] = {
        left: leftBase + heroW,
        top: topBase,
        width: secW + tertW,
        height: Math.floor(h / 2)
      };
      rawRects.push({
        left: leftBase + heroW,
        top: topBase + Math.floor(h / 2),
        width: secW + tertW,
        height: h - Math.floor(h / 2)
      });
    }

    if (count > 6) {
      const extraCount = count - 6;
      const extraH = Math.floor(h / extraCount);
      for (let i = 0; i < extraCount; i++) {
        rawRects.push({
          left: leftBase + heroW + secW,
          top: topBase + i * extraH,
          width: tertW,
          height: i === extraCount - 1 ? h - i * extraH : extraH
        });
      }
    }

    rawRects = rawRects.slice(0, count);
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
    const mainW = Math.floor(w * 0.65);
    const sideW = w - mainW;
    const sideCount = count - 1;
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
    const mainH = Math.floor(h * 0.65);
    const botH = h - mainH;
    const botCount = count - 1;
    const botW = Math.floor(w / botCount);
    rawRects = [{ left: leftBase, top: topBase, width: w, height: mainH }];
    for (let i = 0; i < botCount; i++) {
      rawRects.push({
        left: leftBase + i * botW,
        top: topBase + mainH,
        width: i === botCount - 1 ? w - i * botW : botW,
        height: botH
      });
    }
  } else {
    const cols = layout === "3x3" ? 3 : Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const cw = Math.floor(w / cols);
    const ch = Math.floor(h / rows);

    for (let i = 0; i < count; i++) {
      const r = Math.floor(i / cols);
      const rowCount = Math.min(cols, count - r * cols);
      const rowWidth = w / rowCount;
      const c = i % cols;
      rawRects.push({
        left: leftBase + c * rowWidth,
        top: topBase + r * ch,
        width: c === rowCount - 1 ? w - c * rowWidth : rowWidth,
        height: r === rows - 1 ? h - r * ch : ch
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
    const activeSpan = activeSlots.reduce((span, slot, index) => {
      const paneIndex = typeof slot.paneIndex === "number" ? slot.paneIndex : index;
      return Math.max(span, paneIndex + 1);
    }, 0);
    const layoutPaneCount = reflow ? activeSlots.length : Math.max(activeSpan, 1);

    const fullRects = computeSlotRects(layoutPaneCount, layout, area);
    const flowedRects = computeSlotRects(activeSlots.length, layout, area);

    const allWins = await getCachedNormalWindows(Boolean(msg.forceRefreshWindows));
    const updated = [];
    const geometry = [];
    const addedSet = new Set(Array.isArray(msg.addedTabIds) ? msg.addedTabIds : []);
    const sourceWindowIds = new Set();
    const tabInfos = await Promise.all(activeSlots.map((slot) => api.tabs.get(slot.tabId).catch(() => null)));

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
    } finally {
      if (temporaryTabIds.length > 0) {
        await Promise.all(temporaryTabIds.map((tabId) => api.tabs.remove(tabId).catch(() => {})));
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
    if (controllerTabId != null) {
      return api.tabs.sendMessage(controllerTabId, { type: "GET_LAYOUT_STATE" }).catch(() => ({
        paneCount: 6,
        occupiedPanes: []
      }));
    }
    return Promise.resolve({ paneCount: 6, occupiedPanes: [] });
  }

  if (
    msg.type === "PROMOTE_FROM_WINDOW" ||
    msg.type === "WINDOW_AUDIO_CHANGED" ||
    msg.type === "TILE_WINDOWS_FROM_WINDOW"
  ) {
    const payload = {
      ...msg,
      sourceTabId: sender?.tab?.id ?? null
    };
    if (msg.type === "WINDOW_AUDIO_CHANGED" && sender?.tab?.id != null) {
      const prev = activePaneOverlays.get(sender.tab.id) || {};
      activePaneOverlays.set(sender.tab.id, {
        ...prev,
        muted: Boolean(msg.muted),
        volume: typeof msg.volume === "number" ? msg.volume : (msg.muted ? 0 : 1)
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
      const prev = activePaneOverlays.get(msg.tabId) || {};
      activePaneOverlays.set(msg.tabId, {
        ...prev,
        muted,
        volume: muted ? 0 : (prev.volume > 0 ? prev.volume : 1)
      });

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
      await setTabMaximizedState(msg.tabId, false);
      return { ok: true };
    })();
  }

  return false;
});