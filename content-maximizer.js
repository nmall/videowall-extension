(() => {
  if (globalThis.__VW_MAXIMIZER_LOADED__) return;
  globalThis.__VW_MAXIMIZER_LOADED__ = true;

  const api = globalThis.browser ?? globalThis.chrome;
  let desiredMuted = null;
  let isLayoutMaximized = false;

  const STYLE_ID = "vw-window-max-style";
  const KEEP_ATTR = "data-vw-keep-chain";
  const TARGET_ATTR = "data-vw-target-video";

  function queryVideosDeep(root = document, found = []) {
    if (!root || !root.querySelectorAll) return found;

    for (const v of root.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech")) {
      if (v.tagName === "VIDEO" && !found.includes(v)) {
        found.push(v);
      }
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      if (node.shadowRoot) {
        queryVideosDeep(node.shadowRoot, found);
      }
      node = walker.nextNode();
    }

    return found;
  }

  function findLargestVideo() {
    const videos = queryVideosDeep(document);
    if (!videos.length) return null;
    return videos.sort(
      (a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight)
    )[0];
  }

  function clearKeepChainMarkers() {
    document.querySelectorAll(`[${KEEP_ATTR}]`).forEach((el) => el.removeAttribute(KEEP_ATTR));
    document.querySelectorAll(`[${TARGET_ATTR}]`).forEach((el) => el.removeAttribute(TARGET_ATTR));
  }

  function markKeepChain(videoEl) {
    clearKeepChainMarkers();
    if (!videoEl) return;

    videoEl.setAttribute(TARGET_ATTR, "1");
    let curr = videoEl;
    while (curr && curr !== document.documentElement) {
      if (curr.nodeType === Node.ELEMENT_NODE) {
        curr.setAttribute(KEEP_ATTR, "1");
      }
      curr = curr.parentElement || (curr.getRootNode && curr.getRootNode().host) || null;
    }
    if (document.body) {
      document.body.setAttribute(KEEP_ATTR, "1");
    }
    document.documentElement.setAttribute(KEEP_ATTR, "1");
  }

  function removeMaximizeInWindow() {
    isLayoutMaximized = false;
    const existing = document.getElementById(STYLE_ID);
    if (existing) existing.remove();
    clearKeepChainMarkers();
  }

  function applyMaximizeInWindow() {
    if (!isLayoutMaximized) return;

    const targetVideo = findLargestVideo();
    if (!targetVideo) return;

    markKeepChain(targetVideo);

    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(style);
    }

    style.textContent = `
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        overflow: hidden !important;
        background: #000 !important;
      }

      body > :not([${KEEP_ATTR}="1"]) {
        display: none !important;
      }

      [${KEEP_ATTR}="1"] :not([${KEEP_ATTR}="1"]):not(video):not(.vjs-tech):not(source):not(track) {
        display: none !important;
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
      video.vw-maximized-video,
      .vjs-tech {
        display: block !important;
        visibility: visible !important;
        position: fixed !important;
        inset: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        max-width: 100vw !important;
        max-height: 100vh !important;
        object-fit: contain !important;
        background: #000 !important;
        z-index: 2147483647 !important;
      }
    `;

    targetVideo.classList.add("vw-maximized-video");
  }

  function applyMuteToFrame(muted) {
    const videos = queryVideosDeep(document);
    for (const v of videos) {
      v.muted = Boolean(muted);
      if (!muted && v.volume === 0) {
        v.volume = 1;
      }
      v.dispatchEvent(new Event("volumechange", { bubbles: true }));
    }
    return videos.length;
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === "PING") {
      return Promise.resolve({ ok: true });
    }
    if (msg.type === "CHECK_VIDEO") {
      const videos = queryVideosDeep(document);
      return Promise.resolve({ hasVideo: videos.length > 0, videoCount: videos.length });
    }
    if (msg.type === "SET_MAXIMIZED") {
      if (msg.enabled) {
        isLayoutMaximized = true;
        applyMaximizeInWindow();
      } else {
        removeMaximizeInWindow();
      }
      return Promise.resolve({ ok: true, maximized: isLayoutMaximized });
    }
    if (msg.type === "SET_MUTE") {
      desiredMuted = Boolean(msg.muted);
      const count = applyMuteToFrame(desiredMuted);
      setTimeout(() => {
        if (desiredMuted !== null) applyMuteToFrame(desiredMuted);
      }, 150);
      return Promise.resolve({ ok: true, updatedCount: count });
    }
    return false;
  });

  const observer = new MutationObserver(() => {
    if (isLayoutMaximized) {
      applyMaximizeInWindow();
    }
    if (desiredMuted !== null) {
      applyMuteToFrame(desiredMuted);
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });
})();