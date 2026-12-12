(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const peers = new Map(); // key: `${gridTabId}:${paneId}` -> { pc, stream }

  function findPrimaryVideo() {
    const videos = Array.from(document.querySelectorAll("video"));
    if (!videos.length) return null;
    return videos.sort(
      (a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight)
    )[0];
  }

  function captureVideoStream(video) {
    if (typeof video.mozCaptureStream === "function") {
      return video.mozCaptureStream();
    }
    if (typeof video.captureStream === "function") {
      return video.captureStream();
    }
    throw new Error("Stream capture not supported on this video element.");
  }

  function cleanupPeer(key) {
    const entry = peers.get(key);
    if (!entry) return;
    try {
      entry.pc.close();
      entry.stream?.getTracks().forEach((t) => t.stop());
    } catch (_) {}
    peers.delete(key);
  }

  async function startStreamToGrid(gridTabId, paneId) {
    const key = `${gridTabId}:${paneId}`;
    cleanupPeer(key);

    const video = findPrimaryVideo();
    if (!video) {
      await api.runtime.sendMessage({
        type: "SIGNAL_TO_GRID",
        gridTabId,
        paneId,
        signal: { kind: "error", error: "No <video> element found in tab." }
      }).catch(() => {});
      return;
    }

    let stream;
    try {
      stream = captureVideoStream(video);
    } catch (err) {
      await api.runtime.sendMessage({
        type: "SIGNAL_TO_GRID",
        gridTabId,
        paneId,
        signal: { kind: "error", error: err.message }
      }).catch(() => {});
      return;
    }

    if (!stream || stream.getTracks().length === 0) {
      await api.runtime.sendMessage({
        type: "SIGNAL_TO_GRID",
        gridTabId,
        paneId,
        signal: {
          kind: "error",
          error: "Captured stream has 0 tracks. Play the video in the source tab first."
        }
      }).catch(() => {});
      return;
    }

    const pc = new RTCPeerConnection();
    peers.set(key, { pc, stream });

    stream.getTracks().forEach((track) => pc.addTrack(track, stream));

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        api.runtime.sendMessage({
          type: "SIGNAL_TO_GRID",
          gridTabId,
          paneId,
          signal: { kind: "ice", candidate: event.candidate, gridTabId }
        }).catch(() => {});
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    await api.runtime.sendMessage({
      type: "SIGNAL_TO_GRID",
      gridTabId,
      paneId,
      signal: { kind: "offer", sdp: pc.localDescription, gridTabId }
    }).catch(() => {});
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === "CHECK_VIDEO") {
      const count = document.querySelectorAll("video").length;
      return Promise.resolve({ hasVideo: count > 0, videoCount: count });
    }

    if (msg.type === "VW_SIGNAL" && msg.from === "grid") {
      const gridTabId = msg.signal?.gridTabId;
      if (gridTabId == null) return false;

      const key = `${gridTabId}:${msg.paneId}`;
      const entry = peers.get(key);

      if (msg.signal.kind === "start") {
        startStreamToGrid(gridTabId, msg.paneId);
      } else if (msg.signal.kind === "stop") {
        cleanupPeer(key);
      } else if (msg.signal.kind === "answer" && entry) {
        entry.pc.setRemoteDescription(new RTCSessionDescription(msg.signal.sdp)).catch(() => {});
      } else if (msg.signal.kind === "ice" && entry && msg.signal.candidate) {
        entry.pc.addIceCandidate(new RTCIceCandidate(msg.signal.candidate)).catch(() => {});
      }
    }

    return false;
  });
})();