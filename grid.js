const api = globalThis.browser ?? globalThis.chrome;

const params = new URLSearchParams(location.search);
const controllerWindowId = params.get("controllerWindowId")
  ? parseInt(params.get("controllerWindowId"), 10)
  : null;

let myTabId = null;
let panes = [
  { id: 0, tabId: null, windowId: null, title: "", url: "" },
  { id: 1, tabId: null, windowId: null, title: "", url: "" },
  { id: 2, tabId: null, windowId: null, title: "", url: "" },
  { id: 3, tabId: null, windowId: null, title: "", url: "" }
];

let promoteTargets = [0, 1, 2];
let activePickerPaneIndex = null;
let dragSourceIndex = null;

const gridContainer = document.getElementById("grid-container");
const layoutSelect = document.getElementById("layout-preset");
const modal = document.getElementById("tab-picker-modal");

async function init() {
  const selfTab = await api.tabs.getCurrent?.();
  myTabId = selfTab?.id ?? null;

  updatePromoteDropdowns();
  renderGrid();
  bindGlobalEvents();
  await notifyActiveLayoutTabs();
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
    select.onchange = (e) => {
      promoteTargets[idx] = parseInt(e.target.value, 10);
      renderGrid();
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

async function syncTileWindows(focusTabId = null) {
  const slots = panes.map((p, paneIndex) => ({
    paneIndex,
    tabId: p.tabId,
    windowId: p.windowId
  }));

  const res = await api.runtime.sendMessage({
    type: "TILE_PANES",
    controllerWindowId,
    layout: layoutSelect.value,
    slots,
    focusTabId
  }).catch(() => null);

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
  const fields = ["tabId", "windowId", "title", "url"];
  for (const key of fields) {
    const tmp = panes[idxA][key];
    panes[idxA][key] = panes[idxB][key];
    panes[idxB][key] = tmp;
  }
  renderGrid();

  const focusTabId = focusTargetIdx != null ? panes[focusTargetIdx]?.tabId : null;
  await syncTileWindows(focusTabId);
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

    const unloadBtn = document.createElement("button");
    unloadBtn.textContent = "✕";
    unloadBtn.title = "Close Video Tab & Clear Pane";
    unloadBtn.onclick = async () => {
      if (pane.tabId) {
        api.runtime.sendMessage({ type: "CLOSE_TAB", tabId: pane.tabId }).catch(() => {});
      }
      pane.tabId = null;
      pane.windowId = null;
      pane.title = "";
      pane.url = "";
      renderGrid();
      await notifyActiveLayoutTabs();
    };

    actions.append(pickBtn, reloadBtn, unloadBtn);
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
      metaEl.textContent = `Tab #${pane.tabId}${pane.windowId ? ` • Window #${pane.windowId}` : ""}`;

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

async function openTabPicker(paneIndex) {
  activePickerPaneIndex = paneIndex;
  const tabListEl = document.getElementById("tab-list");
  tabListEl.innerHTML = "Scanning open tabs for videos...";
  modal.showModal();

  const videoTabs = await api.runtime.sendMessage({ type: "GET_VIDEO_TABS" });

  tabListEl.innerHTML = "";
  const filtered = (videoTabs || []).filter((t) => t.tabId !== myTabId);

  if (!filtered.length) {
    const msgEl = document.createElement("p");
    msgEl.style.padding = "10px";
    msgEl.style.color = "#a1a1aa";
    msgEl.textContent = "No video tabs detected. Open a page with an HTML5 <video> and try again.";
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
    infoEl.textContent = `Tab #${tab.tabId} • ${tab.url.slice(0, 65)}`;

    meta.append(titleEl, infoEl);
    item.appendChild(meta);

    item.onclick = async () => {
      panes[activePickerPaneIndex].tabId = tab.tabId;
      panes[activePickerPaneIndex].windowId = tab.windowId;
      panes[activePickerPaneIndex].title = tab.title;
      panes[activePickerPaneIndex].url = tab.url;
      modal.close();
      renderGrid();
      await syncTileWindows();
    };
    tabListEl.appendChild(item);
  });
}

function setMuteAll(muted) {
  panes.forEach((pane) => {
    if (!pane.tabId) return;
    api.runtime.sendMessage({
      type: "SET_TAB_MUTE",
      tabId: pane.tabId,
      muted
    }).catch(() => {});
  });
}

function bindGlobalEvents() {
  layoutSelect.onchange = async (e) => {
    const val = e.target.value;
    gridContainer.className = `layout-${val}`;
    gridContainer.style.gridTemplateColumns = "";
    gridContainer.style.gridTemplateRows = "";

    const requiredCount = val === "3x3" ? 9 : (val === "1x2" || val === "2x1") ? 2 : 4;
    while (panes.length < requiredCount) {
      panes.push({ id: panes.length, tabId: null, windowId: null, title: "", url: "" });
    }
    updatePromoteDropdowns();
    renderGrid();
    await notifyActiveLayoutTabs();
    await syncTileWindows();
  };

  document.getElementById("btn-add-pane").onclick = async () => {
    panes.push({ id: panes.length, tabId: null, windowId: null, title: "", url: "" });
    gridContainer.style.gridTemplateColumns = `repeat(${Math.ceil(Math.sqrt(panes.length))}, 1fr)`;
    gridContainer.style.gridTemplateRows = "";
    updatePromoteDropdowns();
    renderGrid();
    await syncTileWindows();
  };

  document.getElementById("btn-remove-pane").onclick = async () => {
    if (panes.length > 1) {
      panes.pop();
      updatePromoteDropdowns();
      renderGrid();
      await notifyActiveLayoutTabs();
      await syncTileWindows();
    }
  };

  document.getElementById("btn-tile-now").onclick = () => syncTileWindows();
  document.getElementById("btn-mute-all").onclick = () => setMuteAll(true);
  document.getElementById("btn-unmute-all").onclick = () => setMuteAll(false);

  document.getElementById("btn-reload-all").onclick = () => {
    panes.forEach((pane) => {
      if (!pane.tabId) return;
      api.runtime.sendMessage({ type: "RELOAD_TAB", tabId: pane.tabId }).catch(() => {});
    });
  };

  document.getElementById("btn-unload-all").onclick = async () => {
    panes.forEach((pane) => {
      if (pane.tabId) {
        api.runtime.sendMessage({ type: "CLOSE_TAB", tabId: pane.tabId }).catch(() => {});
      }
      pane.tabId = null;
      pane.windowId = null;
      pane.title = "";
      pane.url = "";
    });
    renderGrid();
    await notifyActiveLayoutTabs();
  };

  document.getElementById("btn-close-modal").onclick = () => modal.close();
}

init();