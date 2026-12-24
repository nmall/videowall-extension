# VideoWall Multi-Window Tiler

A Firefox Manifest V3 WebExtension for arranging video tabs in separate browser windows and controlling them from a central layout tab.

## Features

- Tile tabs in `hero-stack`, `2x2`, `1x2`, `2x1`, `3x3`, `hero-left`, or `hero-top` layouts.
- Add the active tab from the toolbar popup, choose a pane, or find video tabs in the controller's searchable picker.
- Add all tabs matching the picker filter.
- Promote and swap panes without changing the window assigned to each occupied slot; swap an occupied pane into an empty pane to move it.
- Remove a pane from the layout automatically when its browser window is closed, or unassign a tab from the controller or the video-window overlay to return it to its original window.
- Control video playback, seeking, mute, volume, solo, reload, unassign, and maximize from each pane's overlay, plus per-pane play/pause and maximize/restore controls in the controller.
- Maximize a video within its window, then restore page styles and audio when it leaves the layout.
- Remember the pre-layout tab order, active tabs, and window bounds for **Unassign All** restoration.

## Install for Development 

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Select **This Firefox** and **Load Temporary Add-on...**.
3. Choose this project's `manifest.json`.
4. Use the VideoWall toolbar button to add the active tab or open the layout controller.

Temporary add-ons are removed when Firefox restarts. This project has no build step or external dependencies.

## Use

1. Open a video tab and select **+ Add to Layout** from the toolbar popup. Choose **Next Free** or a specific pane.
2. Select **Open / Focus Layout Tab** to open the controller.
3. Select a layout and use **🪟 Tile** to position the video windows, or drag the column/row boundary handles in the controller grid to resize them.
4. Use the pane controls to assign or reload a tab, play/pause or maximize it, promote/swap panes, or unassign a tab (`⏏` in the video-window overlay or **⏏ Unassign Tab** under the pane's `⋯` menu) to return it to its original window.
5. Use **+ Pane** and **- Pane** to change the number of slots. **Unassign All** (Session menu) returns tabs to their original windows and positions, restores tab order and active tabs, and restores window bounds/state when available.

When P1 is first assigned, it reuses that tab's source window so ordinary tabs that shared the window remain with P1.

The **Reflow** checkbox is off by default. With it off, pane indices keep their positions; trailing unused preset slots are omitted from the calculated layout. Enable Reflow to arrange only occupied panes into the available layout, including partial rows.

The **Promote Targets** selectors control which pane destinations appear on the video-window overlays. The overlay appears on pointer movement over the video window and auto-hides after 1.5 seconds: play/pause, seek, mute/volume/solo, maximize/restore, tile, reload, unassign, and promote/swap.

## Permissions

- `tabs`: find, move, and manage tabs and their windows.
- `scripting`: detect video elements and inject the page controls.
- `<all_urls>` host access: inspect pages for video and run controls on supported pages.

## Notes and Limitations

- Playback and seeking operate on the largest video element found in the page. Seeking is unavailable for live streams or media without a finite duration.
- Sites with DRM, restrictive frames, or unusual custom players may not expose video controls to the extension.
- A black video frame can still occur on initial tiling, pane swaps, or boundary resizes on some sites; reloading the pane (`↻` in the overlay or pane header) is the current workaround.
- A user's explicit unmaximize choice is preserved through page navigation and later retile operations while the tab remains in the layout.
- Window placement uses the display metrics of the first active pane. Windows are created at a safe origin and positioned afterward to reduce monitor-edge relocation on Windows.
- The extension can raise tiled windows during add/remove actions, but Firefox does not provide an always-on-top setting for multiple windows.
- The controller logs `[VideoWall] placement geometry` in its developer console when a tile pass completes. This includes the target area and requested/actual window bounds.

## Validation

There is no automated test suite configured. Basic syntax checks can be run with:

```sh
node --check background.js
node --check grid.js
node --check content-maximizer.js
```
