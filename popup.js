const api = globalThis.browser ?? globalThis.chrome;

const tabTitleEl = document.getElementById("tab-title");
const paneSelectEl = document.getElementById("pane-select");
const addBtn = document.getElementById("btn-add-tab");
const openGridBtn = document.getElementById("btn-open-grid");
const statusEl = document.getElementById("status");

let currentTab = null;

async function init() {
  const [activeTab] = await api.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  currentTab = activeTab || null;

  if (!currentTab || !currentTab.id) {
    tabTitleEl.textContent = "No active tab found";
    addBtn.disabled = true;
    return;
  }

  tabTitleEl.textContent = currentTab.title || `Tab #${currentTab.id}`;
  tabTitleEl.title = currentTab.title || "";

  const state = await api.runtime.sendMessage({ type: "GET_LAYOUT_STATE" }).catch(() => null);
  const paneCount = Math.max(1, state?.paneCount || 6);
  const occupied = new Set(state?.occupiedPanes || []);

  paneSelectEl.innerHTML = "";
  const autoOpt = document.createElement("option");
  autoOpt.value = "auto";
  autoOpt.textContent = "Next Free";
  paneSelectEl.appendChild(autoOpt);

  for (let i = 0; i < paneCount; i++) {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = occupied.has(i) ? `P${i + 1} (used)` : `P${i + 1}`;
    paneSelectEl.appendChild(opt);
  }
}

addBtn.onclick = async () => {
  if (!currentTab?.id) return;
  addBtn.disabled = true;
  statusEl.textContent = "Adding to layout...";

  const targetPaneIndex = paneSelectEl.value === "auto"
    ? null
    : parseInt(paneSelectEl.value, 10);

  await api.runtime.sendMessage({
    type: "ADD_TAB_TO_LAYOUT",
    tab: {
      tabId: currentTab.id,
      windowId: currentTab.windowId,
      title: currentTab.title || "Untitled Tab",
      url: currentTab.url || ""
    },
    targetPaneIndex,
    callerWindowId: currentTab.windowId ?? null
  }).catch(() => {});

  statusEl.textContent = "Added!";
  window.close();
};

openGridBtn.onclick = async () => {
  await api.runtime.sendMessage({
    type: "OPEN_CONTROLLER_TAB",
    callerWindowId: currentTab?.windowId ?? null
  }).catch(() => {});
  window.close();
};

init();