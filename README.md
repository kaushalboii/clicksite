<p align="center">
  <img src="./assets/banner.svg" alt="ClickSite — Full-page screen capture powered by Rust and WebAssembly" width="100%" />
</p>

<p align="center">
  <a href="https://kaushalboii.github.io/clicksite/"><img src="https://img.shields.io/badge/website-live%203D%20site-0A0A0A?style=flat-square" alt="Live Website" /></a>
  <a href="https://microsoftedge.microsoft.com/addons/detail/gkijfdgcndlngpbclpngkdmiocnclbdp"><img src="https://img.shields.io/badge/Edge%20Add--ons-live-0A0A0A?style=flat-square" alt="Microsoft Edge Add-ons" /></a>
  <a href="https://github.com/kaushalboii/clicksite/releases/latest"><img src="https://img.shields.io/github/v/release/kaushalboii/clicksite?style=flat-square&color=0A0A0A&label=release" alt="Latest Release" /></a>
  <a href="https://github.com/kaushalboii/clicksite/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/kaushalboii/clicksite/ci.yml?style=flat-square&color=0A0A0A&label=ci" alt="CI Status" /></a>
  <img src="https://img.shields.io/badge/core-Rust%20%2F%20WASM-0A0A0A?style=flat-square" alt="Rust/WASM" />
  <img src="https://img.shields.io/badge/license-MIT-0A0A0A?style=flat-square" alt="MIT License" />
</p>

**Website:** [kaushalboii.github.io/clicksite](https://kaushalboii.github.io/clicksite/) · **Edge Store:** [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/gkijfdgcndlngpbclpngkdmiocnclbdp) · **Download:** [Latest Release `.zip`](https://github.com/kaushalboii/clicksite/releases/latest/download/clicksite-extension.zip)

Open-source full-page screenshot extension for Chrome, Edge, Brave, and Arc. No ads, no paywalled editor, no telemetry, and no broad `"Read your browsing history"` permission.

ClickSite captures scrolling pages, inner dashboard containers, visible viewports, and selected regions — then opens a clean, distraction-free viewer with built-in Rust/WASM annotation, redaction, auto-trim, and multi-page PDF 1.4 export.

<p align="center">
  <img src="./assets/viewer-preview.svg" alt="ClickSite Capture Viewer" width="100%" />
</p>

---

## Install (2 minutes)

### Option A — Microsoft Edge Add-ons (1-click)
Install directly from the official store listing: [ClickSite on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/gkijfdgcndlngpbclpngkdmiocnclbdp).

### Option B — Download Release Zip (Chrome / Edge / Brave / Arc)
1. Grab **`clicksite-extension.zip`** from the [Latest Release](https://github.com/kaushalboii/clicksite/releases/latest) and unzip it.
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder.
5. Pin **ClickSite** to your toolbar.

### Option C — Build from Source (Pure Rust Workspace)
Requires [Rust](https://rustup.rs/) with `wasm32-unknown-unknown`:

```bash
rustup target add wasm32-unknown-unknown
cargo run -p clicksite-builder -- all
```

No Python. No npm install. No bundler dependencies. One Rust command generates the monochrome PNG icons + SVG favicon, compiles `clicksite_engine.wasm` (`--release`), assembles `dist/`, and packages `clicksite-extension.zip`.

Load `/path/to/clicksite/dist` via `chrome://extensions` → **Load unpacked**.

---

## Keyboard Shortcuts

| Action | Shortcut | Notes |
| :--- | :--- | :--- |
| Full Page Capture | `Alt + Shift + C` | Avoids GoFullPage's `Alt + Shift + P` collision |
| Visible Viewport | `Alt + Shift + V` | Works on `chrome://newtab/` too |
| Select Region | `Alt + Shift + S` | Shadow-DOM crosshair overlay |
| Cancel active capture | `Esc` | Restores scrollbars & scroll position |

> **If you still have GoFullPage installed:** pressing `Alt + Shift + P` will trigger GoFullPage, not ClickSite. Use **`Alt + Shift + C`**, click the black-and-white ClickSite toolbar icon, or disable GoFullPage in `chrome://extensions` and rebind shortcuts at `chrome://extensions/shortcuts`.

---

## Why Rust + Minimal MV3 Bridge?

Everything that can run in Rust runs in Rust — zero external crates in either workspace member:

- **`engine/` (`clicksite-engine` → `wasm32-unknown-unknown`, ~68 KB release binary)**
  - `find_vertical_overlap` — coarse-to-fine row-sampled seam matcher with contrast weighting & early exit
  - `compute_frame_diff_bp` — frame difference scoring
  - `detect_trim_bounds` — automatic solid-border cropping
  - `detect_dominant_bg` — perimeter color sampling
  - `box_blur_region` — 3-pass separable sliding-window blur
  - `pixelate_region` — mosaic redaction
  - `dim_outside_region` — spotlight callout dimming
  - `pdf.rs` — streaming **PDF 1.4 writer** embedding raw `/DCTDecode` JPEGs with byte-exact `xref` tables and optional URL/date/page footers
  - `format.rs` — path sanitizer & domain extractor
- **`tools/builder/` (`clicksite-builder`)**
  - Pure-Rust supersampled monochrome PNG icon & SVG favicon generator
  - Release WASM builder & `dist/` assembler
  - Pure-Rust ZIP packager with exact CRC-32 checksums

**Honest platform note:** Chrome Manifest V3 does not allow executing a `.wasm` binary directly as a `service_worker`, content script, or HTML `<script>` tag. Those entrypoints live in small, zero-dependency ES-module glue files under `src/` that wire Chrome APIs (`chrome.tabs`, `chrome.scripting`, `chrome.storage`, `chrome.downloads`, Canvas) directly into the Rust/WASM engine.

### Real Numbers (Release WASM, 1280×240 RGBA frame)
| Operation | Time |
| :--- | :--- |
| Vertical seam alignment (exact 200 px match) | `~1.25 ms` |
| Auto-trim border scan | `~0.15 ms` |
| 3-pass separable box blur (`600×160` ROI) | `~5.05 ms` |
| Total WASM engine size | `67.6 KB` |

Page capture itself is rate-limited by Chrome's `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND` (2 calls/sec).

---

## Features at a Glance

- **All Export Formats:** Primary 1-click **PNG** (lossless 1:1 Retina) plus an **`Export ▾`** menu with **SVG** (lossless embedded PNG wrapper), **WebP Lossless**, **WebP High (96%)**, **JPG (98%)**, **PDF 1.4** (Rust/WASM multi-page), **Standalone HTML** offline snapshot, **Copy Image**, and **Copy Base64 Data URL**.
- **Capture Restricted Tabs & Any Window:** Uses Chrome's official `getDisplayMedia` screen picker (1 single frame, zero hacks, zero extra permissions) to grab full-resolution lossless PNG captures of `chrome://` pages, the Chrome Web Store, extension pages, PDFs, or desktop apps.
- **Light & Dark Monochrome UI:** Opens in crisp editorial Light Mode by default with a one-click theme toggle (`◐`) right in the popup and gallery.
- **Built-in Editor (100% Free):** Drag-to-pan (`V`), Crop (`C`), Rust/WASM Auto-Trim, Rectangle (`R`), Arrow (`A`), Line (`L`), Pen (`P`), Highlighter (`H`), Text (`T`), auto-incrementing Step Callouts (`N`), Blur (`B`), Pixelate (`X`), Spotlight (`S`), Undo/Redo, `Ctrl/Cmd + Wheel` zoom.
- **Smart Page Handling:** Inner scrollable container detection, SPA `body` scroller fallback, smart sticky/fixed header suppression, scrollbar hiding, `chrome://newtab/` viewport capture, guaranteed restore on cancel/error.
- **Privacy First:** Only requests `activeTab`, `scripting`, `storage`, `unlimitedStorage`, and `downloads`. Never triggers *"Read your browsing history"*. All captures live in local IndexedDB.

---

## How ClickSite Compares

| Feature | GoFullPage | Full Page Capture | ClickSite |
| :--- | :--- | :--- | :--- |
| Full page, visible & region capture | Yes | Yes | Yes |
| Inner scrollable containers & sticky headers | Yes | Yes | Yes |
| Built-in editor (crop, shapes, arrows, text, blur, pixelate) | Paid | Yes | **Free (100% local)** |
| **Ellipse / Spotlight / Step callouts / WASM auto-trim** | Paid / Partial | Partial | **Built in** |
| **PNG, SVG, WebP, JPG, HTML, Data URL, PDF 1.4** | PNG / JPG / PDF | PNG / JPG / WebP / SVG / PDF | **All + Custom Export Studio** |
| **Open Source (MIT) & Pure Rust/WASM core** | Closed | Closed | **Yes (67.6 KB WASM)** |
| **Restricted-tab official Screen Picker** | No | No | **Yes** |
| **Minimal permissions (no browsing-history warning)** | Requests optional `tabs` | Minimal | **`activeTab` only** |

---

## Tests & Development

```bash
# Lint all Rust workspace crates strictly
cargo clippy --workspace --all-targets -- -D warnings

# Run Rust unit tests (engine + builder PNG/CRC32)
cargo test --workspace

# Full build + zip package
cargo run -p clicksite-builder -- all

# Optional Node live-WASM integration tests
node --test tests/*.test.mjs
```

---

## Repository Layout

```
Cargo.toml              # Rust workspace root (engine + pure-Rust builder)
engine/                 # Zero-dependency Rust/WASM core
  src/lib.rs            # Image stitching, filters, C ABI exports
  src/pdf.rs            # Pure-Rust PDF 1.4 writer (/DCTDecode)
  src/format.rs         # Domain extraction & filename sanitization
tools/builder/          # Pure-Rust icon/favicon generator, builder & ZIP packager
icons/                  # Monochrome PNG icons + favicon.svg (generated by Rust)
assets/                 # README SVG banner & viewer preview
src/                    # Minimal Chrome MV3 glue + black-and-white UI
  background/           # Service worker (rate-limit throttle, commands, New Tab fallback)
  content/              # Scroll engine, sticky suppressor, Shadow-DOM region selector
  editor/               # Clean black-bar capture viewer & slide-out editor
  popup/                # Monochrome toolbar popup with active-tab status pill
  options/              # Tabbed settings + live Rust/WASM benchmark
  history/              # Searchable IndexedDB gallery with segmented filters
  lib/                  # WASM bridge, IndexedDB store, settings
  ui/styles.css         # Pure black & white light/dark design system
tests/                  # Live WASM binary & settings integration tests
manifest.json           # Chrome MV3 manifest (Alt+Shift+C, minimal permissions)
```

---

## License

[MIT](./LICENSE)
