const api = globalThis.browser ?? globalThis.chrome;

let activeLayoutTabIds = new Set();

api.action.onClicked.addListener(async (tab) => {
  const windowId = tab?.windowId;
  const baseUrl = api.runtime.getURL("grid.html");
  const url = windowId != null ? `${baseUrl}?controllerWindowId=${windowId}` : baseUrl;
  await api.tabs.create({ url, windowId });
});

async function ensureContentScript(tabId) {
  try {
    await api.tabs.sendMessage(tabId, { type: "PING" });
    return true;
  } catch (_) {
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
}

async function setTabMaximizedState(tabId, enabled) {
  await ensureContentScript(tabId);
  await api.tabs.sendMessage(tabId, {
    type: "SET_MAXIMIZED",
    enabled: Boolean(enabled)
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

async function tabHasVideoAcrossFrames(tabId) {
  try {
    const res = await api.tabs.sendMessage(tabId, { type: "CHECK_VIDEO" });
    if (res?.hasVideo) return true;
  } catch (_) {}

  if (api.scripting?.executeScript) {
    try {
      const frameResults = await api.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          const videos = document.querySelectorAll("video, video#chat-player_html5_api, .video-js video");
          return videos.length > 0;
        }
      });
      return Array.isArray(frameResults) && frameResults.some((r) => Boolean(r?.result));
    } catch (_) {}
  }

  return false;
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

async function moveTabToWindowSlot(tabId, existingWindowId, rect) {
  let tabInfo = null;
  try {
    tabInfo = await api.tabs.get(tabId);
  } catch (_) {
    return null;
  }

  let winId = existingWindowId ?? tabInfo.windowId;
  const allWins = await api.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  const winExists = allWins.some((w) => w.id === winId);

  if (!winExists) {
    const created = await api.windows.create({
      tabId,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height
    });
    winId = created?.id ?? null;
  } else {
    if (tabInfo.windowId !== winId) {
      await api.tabs.move(tabId, { windowId: winId, index: -1 }).catch(() => {});
    }
    await api.windows.update(winId, {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height
    }).catch(() => {});
  }

  return winId;
}

api.runtime.onMessage.addListener((msg) => {
  if (msg.type === "GET_VIDEO_TABS") {
    return (async () => {
      const tabs = await api.tabs.query({});
      const results = [];

      for (const tab of tabs) {
        if (!tab.id || !tab.url) continue;
        if (
          tab.url.startsWith("about:") ||
          tab.url.startsWith("moz-extension:") ||
          tab.url.startsWith("chrome:") ||
          tab.url.startsWith("edge:")
        ) {
          continue;
        }

        await ensureContentScript(tab.id);
        const hasVideo = await tabHasVideoAcrossFrames(tab.id);
        if (hasVideo) {
          results.push({
            tabId: tab.id,
            windowId: tab.windowId,
            title: tab.title || "Untitled Tab",
            url: tab.url,
            favIconUrl: tab.favIconUrl || ""
          });
        }
      }

      return results;
    })();
  }

  if (msg.type === "SYNC_ACTIVE_LAYOUT" && Array.isArray(msg.activeTabIds)) {
    return (async () => {
      await syncMaximizedTabs(msg.activeTabIds);
      return { ok: true };
    })();
  }

  if (msg.type === "TILE_PANES" && Array.isArray(msg.slots)) {
    return (async () => {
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
      const updated = [];

      await syncMaximizedTabs(activeSlots.map((s) => s.tabId));

      for (let i = 0; i < activeSlots.length; i++) {
        const slot = activeSlots[i];
        const rect = rects[i];
        const winId = await moveTabToWindowSlot(slot.tabId, slot.windowId, rect);
        await setTabMaximizedState(slot.tabId, true);
        updated.push({
          paneIndex: slot.paneIndex,
          tabId: slot.tabId,
          windowId: winId
        });
      }

      if (msg.focusTabId) {
        try {
          const t = await api.tabs.get(msg.focusTabId);
          if (t?.windowId != null) {
            await api.windows.update(t.windowId, { focused: true }).catch(() => {});
          }
          await api.tabs.update(msg.focusTabId, { active: true }).catch(() => {});
        } catch (_) {}
      }

      return { slots: updated };
    })();
  }

  if (msg.type === "FOCUS_TAB_WINDOW" && msg.tabId) {
    return (async () => {
      try {
        const t = await api.tabs.get(msg.tabId);
        if (t?.windowId != null) {
          await api.windows.update(t.windowId, { focused: true }).catch(() => {});
        }
        await api.tabs.update(msg.tabId, { active: true }).catch(() => {});
      } catch (_) {}
      return { ok: true };
    })();
  }

  if (msg.type === "SET_TAB_MUTE" && msg.tabId) {
    return (async () => {
      const muted = Boolean(msg.muted);
      await ensureContentScript(msg.tabId);

      await api.tabs.sendMessage(msg.tabId, {
        type: "SET_MUTE",
        muted
      }).catch(() => {});

      if (api.scripting?.executeScript) {
        await api.scripting.executeScript({
          target: { tabId: msg.tabId, allFrames: true },
          func: (shouldMute) => {
            function collectVideos(root = document, list = []) {
              if (!root || !root.querySelectorAll) return list;
              for (const el of root.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech")) {
                if (el.tagName === "VIDEO" && !list.includes(el)) {
                  list.push(el);
                }
              }
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
              let node = walker.nextNode();
              while (node) {
                if (node.shadowRoot) collectVideos(node.shadowRoot, list);
                node = walker.nextNode();
              }
              return list;
            }

            for (const v of collectVideos(document)) {
              v.muted = shouldMute;
              if (!shouldMute && v.volume === 0) {
                v.volume = 1;
              }
              v.dispatchEvent(new Event("volumechange", { bubbles: true }));
            }
          },
          args: [muted]
        }).catch(() => {});
      }

      return { ok: true };
    })();
  }

  if (msg.type === "RELOAD_TAB" && msg.tabId) {
    api.tabs.reload(msg.tabId).catch(() => {});
    return false;
  }

  if (msg.type === "CLOSE_TAB" && msg.tabId) {
    activeLayoutTabIds.delete(msg.tabId);
    api.tabs.remove(msg.tabId).catch(() => {});
    return false;
  }

  return false;
});