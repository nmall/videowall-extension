(() => {
  if (globalThis.__VW_MAXIMIZER_LOADED__) return;
  globalThis.__VW_MAXIMIZER_LOADED__ = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const DEFAULT_UNMUTE_VOLUME = 0.5;
  let desiredMuted = true;
  let desiredVolume = 0;
  let lastNonZeroVolume = DEFAULT_UNMUTE_VOLUME;
  let isPaneMaximized = false;
  let isInActiveLayout = false;
  let rafId = null;
  let isApplying = false;
  let playbackBindings = null;
  const prunedStyleSnapshots = new Map();
  const videoAudioSnapshots = new Map();

  let overlayConfig = {
    paneIndex: 0,
    promoteTargets: [0, 1, 2],
    paneCount: 6,
    muted: true,
    volume: 0
  };

  
  const HUD_VISIBLE_MS = 1500;
  let isPointerInsideHud = false;

  function triggerHudHoverWake() {
    if (!isInActiveLayout && !isPaneMaximized) return;
    scheduleHudAutoHide(HUD_VISIBLE_MS);
  }

  if (!globalThis.__VW_HUD_WAKE_BOUND__) {
    globalThis.__VW_HUD_WAKE_BOUND__ = true;
    window.addEventListener("pointermove", triggerHudHoverWake, { passive: true });
    window.addEventListener("pointerenter", triggerHudHoverWake, { passive: true });
  }

  const STYLE_ID = "vw-max-style";
  const HUD_ID = "vw-hud";
  const KEEP_ATTR = "data-vw-keep";
  const TARGET_ATTR = "data-vw-target";
  const PRUNED_ATTR = "data-vw-pruned";
  const CAPTION_ATTR = "data-vw-caption";

  // Site-rendered subtitle/caption overlays live beside the <video> element rather
  // than inside it (YouTube .ytp-caption-window-container, Video.js text tracks, etc.).
  const CAPTION_SELECTORS = [
    ".ytp-subtitles-renderer",
    ".ytp-caption-window-container",
    ".ytp-caption-window-rollup",
    ".ytp-caption-window-bottom",
    ".caption-visual-line",
    ".vjs-text-track-display",
    ".vjs-text-track-cue",
    "[class*='subtitle' i]",
    "[class*='caption-window' i]",
    "[class*='text-track' i]",
    "[id*='subtitle' i]",
    "[id*='caption-window' i]",
    "[id*='text-track' i]",
    "[data-testid*='caption' i]",
    "[aria-label*='subtitle' i]",
    "[aria-label*='caption' i]",
    "track"
  ].join(", ");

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
    document.querySelectorAll(`[${KEEP_ATTR}],[${TARGET_ATTR}],[${CAPTION_ATTR}]`).forEach((el) => {
      el.removeAttribute(KEEP_ATTR);
      el.removeAttribute(TARGET_ATTR);
      el.removeAttribute(CAPTION_ATTR);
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

  function isCaptionOverlay(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el === document.body || el === document.documentElement) return false;
    // Already-classified captions keep their overlay positioning across re-checks.
    if (el.hasAttribute(CAPTION_ATTR)) return true;
    if (!el.matches(CAPTION_SELECTORS)) return false;
    if (el.tagName === "TRACK") return true;
    // Only overlay-style caption renderers; ignore static page text such as photo captions.
    const position = getComputedStyle(el).position;
    return position === "absolute" || position === "fixed";
  }

  function markCaptionOverlays() {
    for (const el of document.querySelectorAll(CAPTION_SELECTORS)) {
      if (!isCaptionOverlay(el)) continue;
      // Preserve the caption subtree from DOM pruning and fullscreen resets.
      for (const node of [el, ...el.querySelectorAll("*")]) {
        restorePrunedElement(node);
        node.setAttribute(KEEP_ATTR, "1");
        node.setAttribute(CAPTION_ATTR, "1");
      }
      // Keep (and unprune) the ancestor path so caption containers stay mounted.
      let parent = el.parentElement;
      while (parent && parent !== document.documentElement) {
        restorePrunedElement(parent);
        parent.setAttribute(KEEP_ATTR, "1");
        parent = parent.parentElement;
      }
    }
  }

  function restorePrunedElement(el) {
    if (!el.hasAttribute(PRUNED_ATTR)) return;
    const previousStyle = prunedStyleSnapshots.get(el);
    el.removeAttribute(PRUNED_ATTR);
    if (previousStyle?.value) {
      el.style.setProperty("display", previousStyle.value, previousStyle.priority);
    } else {
      el.style.removeProperty("display");
    }
    prunedStyleSnapshots.delete(el);
  }

  function pruneNonChainNodes(root = document.body) {
    if (!root) return;
    const children = Array.from(root.children || []);
    for (const child of children) {
      if (child.id === STYLE_ID || child.id === HUD_ID) continue;
      if (child.hasAttribute(KEEP_ATTR)) {
        pruneNonChainNodes(child);
      } else {
        if (!prunedStyleSnapshots.has(child)) {
          prunedStyleSnapshots.set(child, {
            value: child.style.getPropertyValue("display"),
            priority: child.style.getPropertyPriority("display")
          });
        }
        child.setAttribute(PRUNED_ATTR, "1");
        child.style.setProperty("display", "none", "important");
      }
    }
  }

  function restorePrunedNodes(keepHud = false) {
    lastMaximizedVideoEl = null;
    document.querySelectorAll(`[${PRUNED_ATTR}]`).forEach(restorePrunedElement);
    document.querySelectorAll(`[${KEEP_ATTR}],[${TARGET_ATTR}],[${CAPTION_ATTR}]`).forEach((el) => {
      el.removeAttribute(KEEP_ATTR);
      el.removeAttribute(TARGET_ATTR);
      el.removeAttribute(CAPTION_ATTR);
    });
    document.querySelectorAll("video.vw-max-video").forEach((v) => {
      v.classList.remove("vw-max-video");
    });
    const style = document.getElementById(STYLE_ID);
    if (style) {
      if (keepHud) {
        style.dataset.vwMaxRules = "";
        injectHudStyle();
      } else {
        style.remove();
      }
    }
    if (!keepHud) {
      clearPlaybackBindings();
      document.getElementById(HUD_ID)?.remove();
    }
  }

  function clearPlaybackBindings() {
    if (!playbackBindings) return;
    const { video, listeners } = playbackBindings;
    for (const [eventName, listener] of listeners) {
      video.removeEventListener(eventName, listener);
    }
    playbackBindings = null;
  }

  function injectHudStyle() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(style);
    }
    if (style.dataset.vwHudRules === "1") return;
    style.dataset.vwHudRules = "1";
    style.textContent = `
      #${HUD_ID} {
        position: fixed !important;
        bottom: 8px !important;
        left: 8px !important;
        right: 8px !important;
        display: flex !important;
        flex-wrap: nowrap !important;
        justify-content: space-between !important;
        align-items: center !important;
        gap: 6px !important;
        padding: 5px 8px !important;
        background: rgba(15, 15, 18, 0.92) !important;
        border: 1px solid rgba(255, 255, 255, 0.2) !important;
        border-radius: 6px !important;
        z-index: 2147483647 !important;
        opacity: 0;
        transition: opacity 0.2s ease !important;
        pointer-events: none;
        font-family: system-ui, sans-serif !important;
        box-sizing: border-box !important;
        overflow: hidden !important;
      }

      #${HUD_ID}.vw-hud-visible {
        opacity: 1;
        pointer-events: auto;
      }

      #${HUD_ID}.vw-hud-hidden {
        opacity: 0 !important;
        pointer-events: none !important;
      }

      .vw-row {
        display: flex !important;
        align-items: center !important;
        flex-wrap: nowrap !important;
        gap: 4px !important;
        min-width: 0 !important;
      }

      #${HUD_ID} > .vw-row:first-child {
        flex: 0 0 auto !important;
      }

      #${HUD_ID} > .vw-row:last-child {
        flex: 1 1 auto !important;
        min-width: 0 !important;
      }

      .vw-badge {
        flex: 0 0 auto !important;
        background: rgba(59, 130, 246, 0.28) !important;
        color: #bfdbfe !important;
        font-size: 11px !important;
        font-weight: 700 !important;
        padding: 2px 6px !important;
        border-radius: 4px !important;
        white-space: nowrap !important;
      }

      .vw-btn {
        flex: 0 0 auto !important;
        background: rgba(39, 39, 42, 0.95) !important;
        color: #f4f4f5 !important;
        border: 1px solid rgba(161, 161, 170, 0.4) !important;
        border-radius: 4px !important;
        padding: 2px 6px !important;
        font-size: 11px !important;
        font-weight: 600 !important;
        line-height: 1.2 !important;
        white-space: nowrap !important;
        cursor: pointer !important;
      }

      .vw-promote {
        background: rgba(37, 99, 235, 0.92) !important;
      }

      .vw-scrubber {
        flex: 1 1 auto !important;
        width: auto !important;
        min-width: 36px !important;
        accent-color: #3b82f6 !important;
        cursor: pointer !important;
      }

      .vw-slider {
        flex: 0 1 72px !important;
        width: 72px !important;
        min-width: 34px !important;
        accent-color: #3b82f6 !important;
        cursor: pointer !important;
      }

      .vw-btn:disabled {
        opacity: 0.45 !important;
        cursor: default !important;
      }

      @media (max-width: 760px) {
        #${HUD_ID} {
          bottom: 4px !important;
          left: 4px !important;
          right: 4px !important;
          gap: 3px !important;
          padding: 3px 5px !important;
        }

        .vw-row {
          gap: 3px !important;
        }

        #${HUD_ID} .vw-btn {
          padding: 2px 4px !important;
          font-size: 10px !important;
        }

        #${HUD_ID} .vw-badge {
          padding: 2px 4px !important;
          font-size: 10px !important;
        }

        #${HUD_ID} .vw-scrubber {
          min-width: 24px !important;
        }

        #${HUD_ID} .vw-slider {
          flex: 0 1 46px !important;
          width: 46px !important;
          min-width: 24px !important;
        }
      }
    ` + (style.dataset.vwMaxRules === "1" ? getMaximizedCssRules() : "");
  }

  function getMaximizedCssRules() {
    return `
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        overflow: hidden !important;
        background: #000 !important;
      }

      [${KEEP_ATTR}="1"]:not([${CAPTION_ATTR}="1"]) {
        position: static !important;
        margin: 0 !important;
        padding: 0 !important;
        border: 0 !important;
        max-width: 100vw !important;
        max-height: 100vh !important;
        background: #000 !important;
      }

      [${KEEP_ATTR}="1"][${CAPTION_ATTR}="1"] {
        z-index: 2147483643 !important;
      }

      .vjs-control-bar,
      .vjs-loading-spinner,
      .vjs-big-play-button,
      .vjs-modal-dialog,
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
    `;
  }

  function injectMaximizedStyle() {
    injectHudStyle();
    const style = document.getElementById(STYLE_ID);
    if (!style || style.dataset.vwMaxRules === "1") return;
    style.dataset.vwMaxRules = "1";
    style.textContent += getMaximizedCssRules();
  }

  
  let hudHideTimer = null;

  function setHudVisible(visible) {
    const hud = document.getElementById(HUD_ID);
    if (!hud) return;
    if (visible) {
      hud.classList.remove("vw-hud-hidden");
      hud.classList.add("vw-hud-visible");
      hud.style.setProperty("opacity", "1", "important");
      hud.style.setProperty("pointer-events", "auto", "important");
    } else {
      hud.classList.remove("vw-hud-visible");
      hud.classList.add("vw-hud-hidden");
      hud.style.setProperty("opacity", "0", "important");
      hud.style.setProperty("pointer-events", "none", "important");
    }
  }

  function scheduleHudAutoHide(delayMs = HUD_VISIBLE_MS) {
    if (hudHideTimer) {
      clearTimeout(hudHideTimer);
      hudHideTimer = null;
    }
    setHudVisible(true);
    if (isPointerInsideHud) return;
    hudHideTimer = setTimeout(() => {
      hudHideTimer = null;
      if (!isPointerInsideHud) {
        setHudVisible(false);
      }
    }, delayMs);
  }

  function renderHud(videoEl) {
    if (window.self !== window.top) return;
    if (!isInActiveLayout && !isPaneMaximized) return;

    clearPlaybackBindings();
    injectHudStyle();

    let hud = document.getElementById(HUD_ID);
    if (!hud) {
      hud = document.createElement("div");
      hud.id = HUD_ID;
      hud.addEventListener("pointerenter", () => {
        isPointerInsideHud = true;
        if (hudHideTimer) {
          clearTimeout(hudHideTimer);
          hudHideTimer = null;
        }
        setHudVisible(true);
      });
      hud.addEventListener("pointerleave", () => {
        isPointerInsideHud = false;
        scheduleHudAutoHide(HUD_VISIBLE_MS);
      });
      document.documentElement.appendChild(hud);
    }

    const activeVideo = videoEl || findLargestVideo();
    const playerMuted = activeVideo
      ? Boolean(activeVideo.muted || activeVideo.volume === 0)
      : Boolean(desiredMuted);
    if (activeVideo && !activeVideo.muted && activeVideo.volume > 0) {
      lastNonZeroVolume = activeVideo.volume;
    } else if (!Boolean(desiredMuted) && typeof desiredVolume === "number" && desiredVolume > 0) {
      lastNonZeroVolume = desiredVolume;
    }
    const playerVol = playerMuted ? 0 : lastNonZeroVolume;
    desiredMuted = playerMuted;
    desiredVolume = playerVol;

    const muted = playerMuted;
    const vol = playerVol;

    hud.textContent = "";

    const left = document.createElement("div");
    left.className = "vw-row";

    const badge = document.createElement("span");
    badge.className = "vw-badge";
    badge.textContent = `P${(overlayConfig.paneIndex ?? 0) + 1}`;
    left.appendChild(badge);

    const targets = Array.isArray(overlayConfig.promoteTargets) ? overlayConfig.promoteTargets : [0, 1, 2];
    const paneCount = overlayConfig.paneCount ?? 6;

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

    const maxToggleBtn = document.createElement("button");
    maxToggleBtn.type = "button";
    maxToggleBtn.className = "vw-btn";
    maxToggleBtn.textContent = isPaneMaximized ? "🗗" : "⛶";
    maxToggleBtn.title = isPaneMaximized ? "Unmaximize Pane" : "Maximize Pane";
    maxToggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isPaneMaximized) {
        isPaneMaximized = false;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        restorePrunedNodes(true);
        applyAudio(desiredMuted, desiredVolume);
        renderHud(findLargestVideo());
        api.runtime.sendMessage({ type: "PANE_MAXIMIZE_CHANGED", paneIndex: overlayConfig.paneIndex, maximized: false }).catch(() => {});
      } else {
        isPaneMaximized = true;
        applyMaximize();
        api.runtime.sendMessage({ type: "PANE_MAXIMIZE_CHANGED", paneIndex: overlayConfig.paneIndex, maximized: true }).catch(() => {});
      }
    });

    const tileBtn = document.createElement("button");
    tileBtn.type = "button";
    tileBtn.className = "vw-btn";
    tileBtn.textContent = "🪟 Tile";
    tileBtn.title = "Tile Windows";
    tileBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      api.runtime.sendMessage({
        type: "TILE_WINDOWS_FROM_WINDOW",
        sourcePaneIndex: overlayConfig.paneIndex
      }).catch(() => {});
    });

    const hudReloadBtn = document.createElement("button");
    hudReloadBtn.type = "button";
    hudReloadBtn.className = "vw-btn";
    hudReloadBtn.textContent = "↻";
    hudReloadBtn.title = "Reload Tab & Re-inject Overlay";
    hudReloadBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      api.runtime.sendMessage({
        type: "RELOAD_PANE_TAB",
        tabId: overlayConfig.tabId ?? null,
        paneIndex: overlayConfig.paneIndex
      }).catch(() => {});
    });

    const hudUnassignBtn = document.createElement("button");
    hudUnassignBtn.type = "button";
    hudUnassignBtn.className = "vw-btn";
    hudUnassignBtn.textContent = "⏏";
    hudUnassignBtn.title = "Unassign Tab & Return to Origin";
    hudUnassignBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      api.runtime.sendMessage({
        type: "UNASSIGN_FROM_WINDOW",
        tabId: overlayConfig.tabId ?? null,
        paneIndex: overlayConfig.paneIndex
      }).catch(() => {});
    });

    left.append(maxToggleBtn, tileBtn, hudReloadBtn, hudUnassignBtn);

    const right = document.createElement("div");
    right.className = "vw-row";

    const playButton = document.createElement("button");
    playButton.type = "button";
    playButton.className = "vw-btn";
    playButton.disabled = !videoEl;
    playButton.setAttribute("aria-label", "Play or pause video");
    playButton.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!videoEl) return;
      if (videoEl.paused || videoEl.ended) {
        videoEl.play()?.catch(() => {});
      } else {
        videoEl.pause();
      }
    });

    const scrubber = document.createElement("input");
    scrubber.type = "range";
    scrubber.min = "0";
    scrubber.max = "1000";
    scrubber.step = "1";
    scrubber.className = "vw-scrubber";
    scrubber.setAttribute("aria-label", "Seek video");
    scrubber.disabled = !videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0;
    scrubber.addEventListener("pointerdown", (e) => e.stopPropagation());
    scrubber.addEventListener("click", (e) => e.stopPropagation());
    scrubber.addEventListener("input", (e) => {
      e.stopPropagation();
      if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
      try {
        videoEl.currentTime = (Number(scrubber.value) / 1000) * videoEl.duration;
      } catch (_) {}
    });

    let isSoloActive = false;
    const hudSoloBtn = document.createElement("button");
    hudSoloBtn.type = "button";
    hudSoloBtn.className = "vw-btn";
    hudSoloBtn.textContent = "🎧";
    hudSoloBtn.title = "Solo This Pane (Unmute This, Mute Others)";
    hudSoloBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      isSoloActive = !isSoloActive;
      hudSoloBtn.textContent = isSoloActive ? "🎧 On" : "🎧";
      hudSoloBtn.title = isSoloActive
        ? "Exit Solo (Restore Previous Mute States)"
        : "Solo This Pane (Unmute This, Mute Others)";
      if (isSoloActive) {
        desiredMuted = false;
        const targetVol = lastNonZeroVolume > 0 ? lastNonZeroVolume : DEFAULT_UNMUTE_VOLUME;
        desiredVolume = targetVol;
        applyAudio(false, targetVol);
        renderHud(videoEl);
      }
      api.runtime.sendMessage({
        type: "SOLO_PANE_FROM_WINDOW",
        tabId: overlayConfig.tabId ?? null,
        sourcePaneIndex: overlayConfig.paneIndex
      }).catch(() => {});
    });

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
    slider.value = String(vol);

    if (videoEl) {
      const updatePlaybackControls = () => {
        const duration = videoEl.duration;
        const hasDuration = Number.isFinite(duration) && duration > 0;
        const nowPaused = Boolean(videoEl.paused || videoEl.ended);
        playButton.textContent = nowPaused ? "▶" : "⏸";
        playButton.title = nowPaused ? "Play" : "Pause";
        api.runtime.sendMessage({
          type: "WINDOW_PLAYBACK_CHANGED",
          tabId: overlayConfig.tabId ?? null,
          paneIndex: overlayConfig.paneIndex,
          paused: nowPaused
        }).catch(() => {});
        scrubber.disabled = !hasDuration;
        scrubber.value = hasDuration
          ? String(Math.round((videoEl.currentTime / duration) * 1000))
          : "0";
        scrubber.title = hasDuration
          ? `${Math.floor(videoEl.currentTime)} / ${Math.floor(duration)} seconds`
          : "Seeking unavailable";

        const realMuted = Boolean(videoEl.muted || videoEl.volume === 0);
        if (!realMuted && videoEl.volume > 0) {
          lastNonZeroVolume = videoEl.volume;
        }
        const realVol = realMuted ? 0 : lastNonZeroVolume;
        desiredMuted = realMuted;
        desiredVolume = realVol;
        muteBtn.textContent = realMuted ? "🔇" : "🔊";
        if (document.activeElement !== slider) {
          slider.value = String(realVol);
        }
      };
      const updateVolumeControlsOnly = () => {
        const realMuted = Boolean(videoEl.muted || videoEl.volume === 0);
        if (!realMuted && videoEl.volume > 0) {
          lastNonZeroVolume = videoEl.volume;
        }
        const realVol = realMuted ? 0 : lastNonZeroVolume;
        desiredMuted = realMuted;
        desiredVolume = realVol;
        muteBtn.textContent = realMuted ? "🔇" : "🔊";
        if (document.activeElement !== slider) {
          slider.value = String(realVol);
        }
        api.runtime.sendMessage({
          type: "WINDOW_AUDIO_CHANGED",
          paneIndex: overlayConfig.paneIndex,
          muted: realMuted,
          volume: realVol,
          lastVolume: lastNonZeroVolume
        }).catch(() => {});
      };
      const eventNames = ["timeupdate", "durationchange", "loadedmetadata", "play", "pause", "ended", "emptied"];
      const listeners = eventNames.map((eventName) => {
        const listener = updatePlaybackControls;
        videoEl.addEventListener(eventName, listener);
        return [eventName, listener];
      });
      listeners.push(["volumechange", updateVolumeControlsOnly]);
      videoEl.addEventListener("volumechange", updateVolumeControlsOnly);
      playbackBindings = { video: videoEl, listeners };
      updatePlaybackControls();
    } else {
      playButton.textContent = "▶";
      playButton.title = "No video available";
      scrubber.title = "Seeking unavailable";
    }

    muteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const currentVideo = videoEl || findLargestVideo();
      const currentlyMuted = currentVideo
        ? Boolean(currentVideo.muted || currentVideo.volume === 0)
        : Boolean(desiredMuted);
      if (!currentlyMuted && currentVideo && currentVideo.volume > 0) {
        lastNonZeroVolume = currentVideo.volume;
      }
      const nextMuted = !currentlyMuted;
      const nextVol = nextMuted ? 0 : (lastNonZeroVolume > 0 ? lastNonZeroVolume : DEFAULT_UNMUTE_VOLUME);
      desiredMuted = nextMuted;
      desiredVolume = nextVol;
      applyAudio(nextMuted, nextVol);
      renderHud(currentVideo);
      api.runtime.sendMessage({
        type: "WINDOW_AUDIO_CHANGED",
        paneIndex: overlayConfig.paneIndex,
        muted: nextMuted,
        volume: nextVol,
        lastVolume: lastNonZeroVolume
      }).catch(() => {});
    });

    slider.addEventListener("input", (e) => {
      e.stopPropagation();
      const val = parseFloat(e.target.value);
      const nowMuted = val <= 0.001;
      if (!nowMuted && val > 0) {
        lastNonZeroVolume = val;
      }
      desiredMuted = nowMuted;
      desiredVolume = nowMuted ? 0 : val;
      applyAudio(nowMuted, nowMuted ? 0 : val);
      muteBtn.textContent = nowMuted ? "🔇" : "🔊";
      api.runtime.sendMessage({
        type: "WINDOW_AUDIO_CHANGED",
        paneIndex: overlayConfig.paneIndex,
        muted: nowMuted,
        volume: nowMuted ? 0 : val,
        lastVolume: lastNonZeroVolume
      }).catch(() => {});
    });

    right.append(playButton, scrubber, muteBtn, slider, hudSoloBtn);
    hud.append(left, right);
  }

  function applyAudio(muted, volume = null) {
    const isMuted = Boolean(muted);
    const videos = document.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech");
    for (const v of videos) {
      if (v.tagName !== "VIDEO") continue;
      if ((isInActiveLayout || isPaneMaximized) && !videoAudioSnapshots.has(v)) {
        videoAudioSnapshots.set(v, {
          muted: v.muted,
          defaultMuted: v.defaultMuted,
          volume: v.volume
        });
      }
      const wasPlaying = !v.paused && !v.ended;
      if (isMuted) {
        if (!v.muted && v.volume > 0) {
          lastNonZeroVolume = v.volume;
        }
        v.muted = true;
      } else {
        v.muted = false;
        if (typeof volume === "number" && !Number.isNaN(volume) && volume > 0) {
          const clamped = Math.max(0.01, Math.min(1, volume));
          v.volume = clamped;
          lastNonZeroVolume = clamped;
        } else if (v.volume === 0) {
          v.volume = lastNonZeroVolume > 0 ? lastNonZeroVolume : DEFAULT_UNMUTE_VOLUME;
        } else {
          lastNonZeroVolume = v.volume;
        }
      }
      if (wasPlaying && v.paused) {
        const p = v.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
    }
  }

  function restoreVideoAudio() {
    for (const [video, previous] of videoAudioSnapshots) {
      video.defaultMuted = previous.defaultMuted;
      video.muted = previous.muted;
      video.volume = previous.volume;
    }
    videoAudioSnapshots.clear();
  }

  
  let lastMaximizedVideoEl = null;

  function recoverBlackVideoFrame(videoEl) {
    if (!videoEl) return;
    try {
      if (!videoEl.paused && videoEl.readyState >= 2) {
        const p = videoEl.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
    } catch (_) {}
  }

  function applyMaximize() {
    if (!isPaneMaximized || isApplying) return;
    isApplying = true;
    try {
      applyAudio(desiredMuted, desiredVolume);
      const videoEl = findLargestVideo();
      injectMaximizedStyle();
      if (videoEl) {
        const videoChanged =
          videoEl !== lastMaximizedVideoEl ||
          !videoEl.isConnected ||
          !videoEl.hasAttribute(TARGET_ATTR);
        if (videoChanged) {
          markChain(videoEl);
          pruneNonChainNodes(document.body);
          lastMaximizedVideoEl = videoEl;
        }
        markCaptionOverlays();
        videoEl.classList.add("vw-max-video");
        recoverBlackVideoFrame(videoEl);
        applyAudio(desiredMuted, desiredVolume);
      } else {
        lastMaximizedVideoEl = null;
      }
      renderHud(videoEl);
    } finally {
      isApplying = false;
    }
  }

  function scheduleMaximize() {
    if (!isPaneMaximized || isApplying || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      applyMaximize();
    });
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === "PING") {
      return Promise.resolve({ ok: true });
    }
    if (msg.type === "REPAINT_VIDEO") {
      const v = findLargestVideo();
      if (v) {
        try {
          v.style.setProperty("opacity", "0.999", "important");
          requestAnimationFrame(() => {
            try {
              v.style.setProperty("opacity", "1", "important");
              if (!v.paused && v.readyState >= 2) {
                const p = v.play();
                if (p && typeof p.catch === "function") p.catch(() => {});
              }
            } catch (_) {}
          });
        } catch (_) {}
      }
      return Promise.resolve({ ok: true });
    }
    if (msg.type === "CHECK_VIDEO") {
      const count = document.querySelectorAll("video, video#chat-player_html5_api, .vjs-tech").length;
      return Promise.resolve({ hasVideo: count > 0, videoCount: count });
    }
    if (msg.type === "SET_MAXIMIZED") {
      const active = msg.active !== undefined ? Boolean(msg.active) : Boolean(msg.enabled);
      if (msg.overlay) {
        const nextMuted = msg.overlay.muted !== undefined ? Boolean(msg.overlay.muted) : true;
        if (typeof msg.overlay.lastVolume === "number" && msg.overlay.lastVolume > 0) {
          lastNonZeroVolume = Math.max(0.01, Math.min(1, msg.overlay.lastVolume));
        } else if (!nextMuted && typeof msg.overlay.volume === "number" && msg.overlay.volume > 0) {
          lastNonZeroVolume = Math.max(0.01, Math.min(1, msg.overlay.volume));
        }
        const nextVol = nextMuted ? 0 : lastNonZeroVolume;
        overlayConfig = {
          tabId: msg.overlay.tabId ?? overlayConfig.tabId ?? null,
          paneIndex: msg.overlay.paneIndex ?? 0,
          promoteTargets: Array.isArray(msg.overlay.promoteTargets) ? msg.overlay.promoteTargets : [0, 1, 2],
          paneCount: msg.overlay.paneCount ?? 6,
          muted: nextMuted,
          volume: nextVol,
          lastVolume: lastNonZeroVolume
        };
        desiredMuted = overlayConfig.muted;
        desiredVolume = overlayConfig.volume;
      }

      isInActiveLayout = active;
      isPaneMaximized = Boolean(msg.enabled);
      if (active && isPaneMaximized) {
        applyAudio(desiredMuted, desiredVolume);
        applyMaximize();
        setTimeout(() => {
          if (isInActiveLayout && isPaneMaximized) applyMaximize();
        }, 250);
        setTimeout(() => {
          if (isInActiveLayout && isPaneMaximized) applyMaximize();
        }, 700);
      } else {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        restorePrunedNodes(active);
        if (active) {
          applyAudio(desiredMuted, desiredVolume);
          renderHud(findLargestVideo());
        } else {
          restoreVideoAudio();
        }
      }
      return Promise.resolve({ ok: true, maximized: isPaneMaximized });
    }
    if (msg.type === "TOGGLE_PLAY_PAUSE") {
      const video = findLargestVideo() || document.querySelector("video");
      if (video) {
        const shouldPause = msg.action === "pause"
          ? true
          : msg.action === "play"
            ? false
            : !video.paused;
        if (shouldPause) {
          video.pause();
        } else {
          const p = video.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        }
      }
      return Promise.resolve({ ok: true });
    }

    if (msg.type === "SET_MUTE") {
      desiredMuted = Boolean(msg.muted);
      if (!desiredMuted) {
        if (typeof msg.volume === "number" && msg.volume > 0) {
          lastNonZeroVolume = Math.max(0.01, Math.min(1, msg.volume));
        } else if (typeof msg.lastVolume === "number" && msg.lastVolume > 0) {
          lastNonZeroVolume = Math.max(0.01, Math.min(1, msg.lastVolume));
        }
        desiredVolume = lastNonZeroVolume > 0 ? lastNonZeroVolume : DEFAULT_UNMUTE_VOLUME;
      } else {
        if (typeof msg.lastVolume === "number" && msg.lastVolume > 0) {
          lastNonZeroVolume = Math.max(0.01, Math.min(1, msg.lastVolume));
        }
        desiredVolume = 0;
      }
      applyAudio(desiredMuted, desiredVolume);
      renderHud(findLargestVideo());
      return Promise.resolve({ ok: true });
    }
    return false;
  });

  if (document.body) {
    let moTimer = null;
    new MutationObserver((mutations) => {
      if ((!isPaneMaximized && !isInActiveLayout) || isApplying) return;
      let relevant = false;
      for (const m of mutations) {
        if (m.target?.id === HUD_ID || m.target?.closest?.(`#${HUD_ID}`)) continue;
        relevant = true;
        break;
      }
      if (!relevant) return;
      applyAudio(desiredMuted, desiredVolume);
      if (moTimer) clearTimeout(moTimer);
      moTimer = setTimeout(() => {
        moTimer = null;
        if (isPaneMaximized) {
          scheduleMaximize();
        } else if (isInActiveLayout) {
          renderHud(findLargestVideo());
        }
      }, 200);
    }).observe(document.body, { childList: true, subtree: true });
  }
})();