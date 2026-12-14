You are debugging and fixing a browser extension (`videowall-extension-master`) that tiles multiple video tabs into arranged windows and manages them from a layout editor (`grid.html` / `grid.js`) coordinated by a background script (`background.js`) and injected content scripts (`content-maximizer.js`, `content-capture.js`).

Several iterations of quick patches have left stubborn regressions. Do NOT apply band-aid timers or ad-hoc wrappers; trace the full end-to-end lifecycle across `grid.js`, `background.js`, and `content-maximizer.js` first, identify every root cause, and implement clean, deterministic fixes.

### Repository Structure
- `manifest.json` — Extension manifest & permissions
- `background.js` — Window tiling (`runTilePanesSerialized`, `computeSlotRects`, `applyCustomColumnBoundaries`, `moveTabToWindowSlot`), maximize/audio state sync (`syncMaximizedTabs`, `setTabMaximizedState`), snapshot persistence & window restoration (`captureLayoutSnapshot`, `restoreLayoutState`), and tab/video commands
- `grid.html`, `grid.css`, `grid.js` — Layout editor UI, pane state (`panes`, `soloPaneIndex`, `customColRatios`, `customRowSplits`), toolbar controls, boundary dragging, and per-pane controls
- `content-maximizer.js` — In-page video isolation/maximizing (`applyMaximize`, `markChain`, `pruneNonChainNodes`, `restorePrunedNodes`, `MutationObserver`), audio application (`applyAudio`), and auto-hiding HUD overlay
- `content-capture.js` — Video discovery/capture helper
- `popup.html`, `popup.js` — Extension popup entry points

### Priority Bugs to Investigate & Fix Root-Cause

1. **Black Video on Initial Load, Pane Swaps, and Boundary Resize (Highest Priority)**
   - **Symptom:** Video elements in one or more panes render black on initial layout load, when swapping panes (`swapPanes`), or when dragging/adjusting layout boundaries (`customColRatios` / `customRowSplits` -> `syncTileWindows`).
   - **Investigate:**
     - How `runTilePanesSerialized` in `background.js` sequences `syncMaximizedTabs(...)` vs. `moveTabToWindowSlot(...)` vs. window bounds/resize updates.
     - How `content-maximizer.js` handles `markChain(videoEl)`, `pruneNonChainNodes(document.body)`, `getMaximizedCssRules()` (`position: fixed !important`, `inset: 0`, `object-fit: contain`), `MutationObserver`, and compositor/hardware video layers during window moves, cross-window tab moves, and bounds changes.
     - Whether multi-`<video>` pages, shadow DOM / player wrappers, `readyState` / `videoWidth` transitions, or repeated DOM pruning/style churn cause black frames.
   - **Requirement:** Ensure videos reliably display active frames on initial load, swaps, and boundary resizes without black frames or runaway DOM/style thrashing.

2. **"Unload All" / Layout Restoration (`RESTORE_LAYOUT` / `#btn-unload-all`) Stops Working Over Time or After Desktop / Window Interactions**
   - **Symptom:** Clicking **Unload All** works initially, but after time passes, the service worker suspends/resumes, windows/tabs are closed or moved, or the user switches virtual desktops / interacts with other windows, **Unload All** fails or leaves tabs/windows in a broken/maximized/stranded state.
   - **Investigate:**
     - How `layoutTabSnapshots`, `layoutWindowSnapshots`, and `layoutWindowToPane` are captured, persisted to `storage.local`, hydrated after service worker suspension, and mutated by `windows.onRemoved` / `tabs.onRemoved` / `tabs.onMoved`.
     - How `restoreLayoutState()` in `background.js` handles missing/closed original windows, stale or closed `seedTabId` values, popup windows vs. normal windows, and tabs that moved while on another desktop or window.
     - How `#btn-unload-all` in `grid.js` handles partial/missing restore results and resets UI/pane state cleanly.
   - **Requirement:** Make **Unload All** resilient across service worker restarts, closed/reordered windows, and virtual desktop switches so maximized states are cleared, tabs/windows are restored cleanly when possible, and stale references never brick the unload action.

3. **Play / Pause All Inconsistency on the Primary Pane & State Isolation from Solo / Mute**
   - **Symptom:**
     - **Play/Pause All** works on non-primary panes or behaves inconsistently on the primary pane.
     - Toggling **Solo** or **Mute/Unmute** can interfere with or appear to pause/alter video play/pause state.
   - **Investigate:**
     - How `grid.js` computes play/pause direction and updates `pane.paused` vs. how `background.js` and `content-maximizer.js` target `<video>` elements (including multiple `<video>` elements on a page, player controllers, and `allFrames`).
     - How `toggleSoloPane`, mute controls, and `renderGrid()` update state so audio/solo toggles strictly touch mute/volume and never clobber playback state or vice versa.
   - **Requirement:** Make Play/Pause All deterministic and consistent across all panes including the primary pane, and keep play/pause state decoupled from solo and mute toggles.

4. **Per-Pane Play/Pause & Max/Unmax Controls + Clean Pane Header UX (and 1.5s HUD Timeout)**
   - Verify each pane in the layout editor has clear, reliable **Play/Pause** and **Maximize/Unmaximize** controls alongside existing tab assignment, mute, and solo controls, with secondary/destructive actions cleanly organized (e.g., an overflow menu) so pane headers stay uncluttered.
   - Keep the in-pane HUD auto-hide timeout at `1500ms` (1.5 seconds) with pointer-move wake behavior.

### Deliverables & Verification
- Explain the exact root causes found for each bug before or alongside your changes.
- Keep changes clean, well-structured, and free of syntax/runtime errors across `background.js`, `grid.js`, and `content-maximizer.js`.
- Provide a concise checklist of edge cases to test manually in the browser (initial tile load, swap primary <-> secondary/tertiary, drag column/row boundaries, solo/mute while playing/paused, play/pause all, switch virtual desktops / close a window, then click Unload All).
