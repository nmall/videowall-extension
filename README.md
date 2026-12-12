# VideoWall Multi-Window Tiler

A Firefox Manifest V3 WebExtension for arranging video tabs in separate browser windows and controlling them from a central layout tab.

## Features

- Tile tabs in `hero-stack`, `2x2`, `1x2`, `2x1`, `3x3`, `hero-left`, or `hero-top` layouts.
- Add the active tab from the toolbar popup, choose a pane, or find video tabs in the controller's searchable picker.
- Add all tabs matching the picker filter.
- Promote and swap panes without changing the window assigned to each occupied slot.
- Control video playback, seeking, mute, and volume from each pane's overlay.
- Maximize a video within its window, then restore the page when it leaves the layout.

## Install for Development

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Select **This Firefox** and **Load Temporary Add-on...**.
3. Choose this project's `manifest.json`.
4. Use the VideoWall toolbar button to add the active tab or open the layout controller.

Temporary add-ons are removed when Firefox restarts. This project has no build step or external dependencies.

## Use

1. Open a video tab and select **+ Add to Layout** from the toolbar popup. Choose **Next Free** or a specific pane.
2. Select **Open / Focus Layout Tab** to open the controller.
3. Select a layout and use **Tile Windows** to position the video windows.
4. Use the pane controls to assign or reload a tab, promote/swap panes, or remove a tab from the layout while keeping its window open.
5. Use **+ Pane** and **- Pane** to change the number of slots. **Unload All** removes every tab from the layout and restores their pages.

The **Reflow** checkbox is off by default. With it off, pane indices keep their positions; trailing unused preset slots are omitted from the calculated layout. Enable Reflow to arrange only occupied panes into the available layout, including partial rows.

The **Promote Targets** selectors control which pane destinations appear on the video-window overlays. Overlay controls are shown when the pointer is over the video window: play/pause, seek, mute/volume, maximize/restore, tile, and promote/swap.

## Permissions

- `tabs`: find, move, and manage tabs and their windows.
- `scripting`: detect video elements and inject the page controls.
- `<all_urls>` host access: inspect pages for video and run controls on supported pages.

## Notes and Limitations

- Playback and seeking operate on the largest video element found in the page. Seeking is unavailable for live streams or media without a finite duration.
- Sites with DRM, restrictive frames, or unusual custom players may not expose video controls to the extension.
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
