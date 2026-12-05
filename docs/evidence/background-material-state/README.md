# Windows acrylic activity-state evidence

These screenshots demonstrate why `window.backgroundMaterial` now accepts an
effect state and re-applies an `active` material on blur/focus.

## Setup

- Host: Windows 11 build 26300, Electron 44.7.0, 2560x1440 at 100% scale.
- Window: 900x620 frameless `BrowserWindow`, `transparent: false`,
  `backgroundColor: '#00000000'`, `backgroundMaterial: 'acrylic'`. This is the
  repro from tauri-runtime-electron#22.
- A static, full-screen gradient window sits behind the sample window so the
  blur can be compared without a changing desktop.
- `harness.cjs` reproduces the captures with `CAPTURE_DIR` pointing at an
  output directory. Run it with the bundled Electron binary:
  `node_modules/electron/dist/electron.exe harness.cjs`.

## Captures

| File | State |
| --- | --- |
| `windows-acrylic-focused.jpg` | Window focused; baseline active acrylic. |
| `windows-acrylic-unfocused-before.jpg` | Window unfocused on current main; DWM drops the acrylic and the window turns flat gray. |
| `windows-acrylic-unfocused-after.jpg` | Window unfocused with `setBackgroundMaterial('acrylic')` re-applied on `blur`; the active acrylic look survives. |

Average crop colour: focused `rgb(85,85,137)`, unfocused before `rgb(83,83,83)`,
unfocused after `rgb(85,85,137)`.

The captures come from a minimal Electron harness because the DSH shell is not
buildable from this repository. macOS rendering was not exercised: the AppKit
state bridge is covered by the runtime fixtures only.
