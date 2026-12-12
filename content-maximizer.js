(() => {
  if (globalThis.__VW_MAXIMIZER_LOADED__) return;
  globalThis.__VW_MAXIMIZER_LOADED__ = true;

  const api = globalThis.browser ?? globalThis.chrome;
  let desiredMuted = null;
  let desiredVolume = null;
  let isLayoutMaximized = false;
  let rafId = null;
  let isApplying = false;

  let overlayConfig = {
    paneIndex: 0,
    promoteTargets: [0, 1, 2],
    paneCount: 4,
    muted: false,
    volume: 1
  };

  const STYLE_ID = "vw-max-style";
  const HUD_ID = "vw-hud";
  const KEEP_ATTR = "data-vw-keep";
  const TARGET_ATTR = "data-vw-target";
  const PRUNED_ATTR = "data-vw-pruned";

  function findLargestVideo() {
    const videos = Array.from(
      document.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech")
    ).filter((el) => el.tagName === "VIDEO");

    if (!videos.length) return null;
    return videos.sort(
      (a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight)
    )[0];
  }

  function markChain(videoEl) {
    document.querySelectorAll(`[${KEEP_ATTR}],[${TARGET_ATTR}]`).forEach((el) => {
      el.removeAttribute(KEEP_ATTR);
      el.removeAttribute(TARGET_ATTR);
    });

    videoEl.setAttribute(TARGET_ATTR, "1");
    let el = videoEl;
    let guard = 0;
    while (el && guard < 64) {
      guard += 1;
      if (el.nodeType === Node.ELEMENT_NODE) {
        el.setAttribute(KEEP_ATTR, "1");
      }
      if (el === document.documentElement) break;
      el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
    }
    document.documentElement?.setAttribute(KEEP_ATTR, "1");
    document.body?.setAttribute(KEEP_ATTR, "1");
  }

  function pruneNonChainNodes(root = document.body) {
    if (!root) return;
    const children = Array.from(root.children || []);
    for (const child of children) {
      if (child.id === STYLE_ID || child.id === HUD_ID) continue;
      if (child.hasAttribute(KEEP_ATTR)) {
        pruneNonChainNodes(child);
      } else {
        child.setAttribute(PRUNED_ATTR, "1");
        child.style.setProperty("display", "none", "important");
      }
    }
  }

  function restorePrunedNodes() {
    document.querySelectorAll(`[${PRUNED_ATTR}]`).forEach((el) => {
      el.removeAttribute(PRUNED_ATTR);
      el.style.removeProperty("display");
    });
    document.querySelectorAll(`[${KEEP_ATTR}],[${TARGET_ATTR}]`).forEach((el) => {
      el.removeAttribute(KEEP_ATTR);
      el.removeAttribute(TARGET_ATTR);
    });
    document.querySelectorAll("video.vw-max-video").forEach((v) => {
      v.classList.remove("vw-max-video");
    });
    document.getElementById(STYLE_ID)?.remove();
    document.getElementById(HUD_ID)?.remove();
  }

  function renderHud(videoEl) {
    if (!isLayoutMaximized || window.self !== window.top) return;

    let hud = document.getElementById(HUD_ID);
    if (!hud) {
      hud = document.createElement("div");
      hud.id = HUD_ID;
      document.documentElement.appendChild(hud);
    }

    const muted = desiredMuted !== null ? desiredMuted : Boolean(videoEl?.muted ?? overlayConfig.muted);
    const vol = desiredVolume !== null ? desiredVolume : (typeof videoEl?.volume === "number" ? videoEl.volume : overlayConfig.volume);

    hud.textContent = "";

    const left = document.createElement("div");
    left.className = "vw-row";

    const badge = document.createElement("span");
    badge.className = "vw-badge";
    badge.textContent = `P${(overlayConfig.paneIndex ?? 0) + 1}`;
    left.appendChild(badge);

    const targets = Array.isArray(overlayConfig.promoteTargets) ? overlayConfig.promoteTargets : [0, 1, 2];
    const paneCount = overlayConfig.paneCount ?? 4;

    targets.forEach((targetIdx) => {
      if (targetIdx < paneCount && targetIdx !== overlayConfig.paneIndex) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "vw-btn vw-promote";
        btn.textContent = `⇄ P${targetIdx + 1}`;
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          api.runtime.sendMessage({
            type: "PROMOTE_FROM_WINDOW",
            sourcePaneIndex: overlayConfig.paneIndex,
            targetPaneIndex: targetIdx
          }).catch(() => {});
        });
        left.appendChild(btn);
      }
    });

    const right = document.createElement("div");
    right.className = "vw-row";

    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "vw-btn";
    muteBtn.textContent = muted ? "🔇" : "🔊";

    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "0";
    slider.max = "1";
    slider.step = "0.02";
    slider.className = "vw-slider";
    slider.value = String(muted ? 0 : vol);

    muteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const nextMuted = !muted;
      const nextVol = !nextMuted && vol === 0 ? 1 : vol;
      desiredMuted = nextMuted;
      desiredVolume = nextVol;
      applyAudio(nextMuted, nextVol);
      renderHud(videoEl);
      api.runtime.sendMessage({
        type: "WINDOW_AUDIO_CHANGED",
        paneIndex: overlayConfig.paneIndex,
        muted: nextMuted,
        volume: nextVol
      }).catch(() => {});
    });

    slider.addEventListener("input", (e) => {
      e.stopPropagation();
      const val = parseFloat(e.target.value);
      const nowMuted = val <= 0.001;
      desiredMuted = nowMuted;
      desiredVolume = val;
      applyAudio(nowMuted, val);
      muteBtn.textContent = nowMuted ? "🔇" : "🔊";
      api.runtime.sendMessage({
        type: "WINDOW_AUDIO_CHANGED",
        paneIndex: overlayConfig.paneIndex,
        muted: nowMuted,
        volume: val
      }).catch(() => {});
    });

    right.append(muteBtn, slider);
    hud.append(left, right);
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        overflow: hidden !important;
        background: #000 !important;
      }

      [${KEEP_ATTR}="1"] {
        position: static !important;
        margin: 0 !important;
        padding: 0 !important;
        border: 0 !important;
        max-width: 100vw !important;
        max-height: 100vh !important;
        background: #000 !important;
      }

      .vjs-control-bar,
      .vjs-loading-spinner,
      .vjs-big-play-button,
      .vjs-modal-dialog,
      .vjs-text-track-display,
      .vjs-poster {
        display: none !important;
      }

      video[${TARGET_ATTR}="1"],
      video.vw-max-video {
        display: block !important;
        visibility: visible !important;
        opacity: 1 !important;
        position: fixed !important;
        inset: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        object-fit: contain !important;
        background: #000 !important;
        z-index: 2147483640 !important;
      }

      #${HUD_ID} {
        position: fixed !important;
        top: 10px !important;
        left: 10px !important;
        right: 10px !important;
        display: flex !important;
        justify-content: space-between !important;
        align-items: center !important;
        padding: 6px 10px !important;
        background: rgba(15, 15, 18, 0.9) !important;
        border: 1px solid rgba(255, 255, 255, 0.2) !important;
        border-radius: 6px !important;
        z-index: 2147483647 !important;
        opacity: 0 !important;
        transition: opacity 0.14s ease !important;
        pointer-events: auto !important;
        font-family: system-ui, sans-serif !important;
      }

      html:hover #${HUD_ID},
      #${HUD_ID}:hover,
      #${HUD_ID}:focus-within {
        opacity: 1 !important;
      }

      .vw-row {
        display: flex !important;
        align-items: center !important;
        gap: 6px !important;
      }

      .vw-badge {
        background: rgba(59, 130, 246, 0.28) !important;
        color: #bfdbfe !important;
        font-size: 11px !important;
        font-weight: 700 !important;
        padding: 2px 7px !important;
        border-radius: 4px !important;
      }

      .vw-btn {
        background: rgba(39, 39, 42, 0.95) !important;
        color: #f4f4f5 !important;
        border: 1px solid rgba(161, 161, 170, 0.4) !important;
        border-radius: 4px !important;
        padding: 3px 8px !important;
        font-size: 12px !important;
        font-weight: 600 !important;
        cursor: pointer !important;
      }

      .vw-promote {
        background: rgba(37, 99, 235, 0.92) !important;
      }

      .vw-slider {
        width: 84px !important;
        accent-color: #3b82f6 !important;
        cursor: pointer !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function applyMaximize() {
    if (!isLayoutMaximized || isApplying) return;
    isApplying = true;
    try {
      const videoEl = findLargestVideo();
      if (!videoEl) return;

      injectStyle();
      markChain(videoEl);
      pruneNonChainNodes(document.body);
      videoEl.classList.add("vw-max-video");
      renderHud(videoEl);
    } finally {
      isApplying = false;
    }
  }

  function scheduleMaximize() {
    if (!isLayoutMaximized || isApplying || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      applyMaximize();
    });
  }

  function applyAudio(muted, volume = null) {
    const videos = document.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech");
    for (const v of videos) {
      if (v.tagName !== "VIDEO") continue;
      if (typeof volume === "number" && !Number.isNaN(volume)) {
        v.volume = Math.max(0, Math.min(1, volume));
      }
      v.muted = Boolean(muted);
      if (!muted && v.volume === 0) v.volume = 1;
    }
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === "PING") {
      return Promise.resolve({ ok: true });
    }
    if (msg.type === "CHECK_VIDEO") {
      const count = document.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech").length;
      return Promise.resolve({ hasVideo: count > 0, videoCount: count });
    }
    if (msg.type === "SET_MAXIMIZED") {
      if (msg.enabled) {
        isLayoutMaximized = true;
        if (msg.overlay) {
          overlayConfig = {
            paneIndex: msg.overlay.paneIndex ?? 0,
            promoteTargets: Array.isArray(msg.overlay.promoteTargets) ? msg.overlay.promoteTargets : [0, 1, 2],
            paneCount: msg.overlay.paneCount ?? 4,
            muted: Boolean(msg.overlay.muted),
            volume: typeof msg.overlay.volume === "number" ? msg.overlay.volume : 1
          };
          desiredMuted = overlayConfig.muted;
          desiredVolume = overlayConfig.volume;
          applyAudio(desiredMuted, desiredVolume);
        }
        applyMaximize();
      } else {
        isLayoutMaximized = false;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        restorePrunedNodes();
      }
      return Promise.resolve({ ok: true, maximized: isLayoutMaximized });
    }
    if (msg.type === "SET_MUTE") {
      desiredMuted = Boolean(msg.muted);
      if (!desiredMuted && (desiredVolume === null || desiredVolume === 0)) desiredVolume = 1;
      applyAudio(desiredMuted, desiredVolume);
      renderHud(findLargestVideo());
      return Promise.resolve({ ok: true });
    }
    return false;
  });

  if (document.body) {
    new MutationObserver((mutations) => {
      if (!isLayoutMaximized || isApplying) return;
      for (const m of mutations) {
        if (m.target?.id === HUD_ID || m.target?.closest?.(`#${HUD_ID}`)) continue;
        scheduleMaximize();
        break;
      }
    }).observe(document.body, { childList: true, subtree: true });
  }
})();