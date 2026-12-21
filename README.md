# ClickSite

**Fast, privacy-first, open-source full-page screen capture & annotation Chrome extension powered by Rust/WebAssembly.**

ClickSite delivers seamless scrolling full-page screenshots, visible area & region capture, a full built-in annotation editor (crop, auto-trim, blur, pixelate, spotlight, arrows, text, step badges), local history gallery, customizable options, and native multi-page PDF 1.4 export — with **zero ads, zero telemetry, zero runtime npm dependencies, and 100% local processing**.

---

## Why Rust + WebAssembly (WASM) + MV3 JavaScript?

Chrome extensions cannot run raw Rust natively inside browser APIs (`chrome.tabs`, `chrome.scripting`, DOM, Canvas). Capture speed itself is rate-limited by Chrome (`MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND` = 2 captures/sec).

**The fastest real-world architecture** pairs:
- **Zero-bloat ES2022+ JavaScript (Chrome Manifest V3):** Instant cold-start popup, minimal permissions (`activeTab`, `scripting`, `storage`, `unlimitedStorage`, `downloads` — no `<all_urls>` host permission).
- **Zero-dependency Rust → WebAssembly (`wasm32-unknown-unknown`, ~68 KB release binary):** Handles CPU-heavy pixel & binary work at native speed:
  - **Exact vertical seam/overlap alignment** (`find_vertical_overlap`) with coarse-to-fine row sampling & early-exit contrast scoring
  - **Separable 3-pass sliding-window box blur** (`box_blur_region`) for smooth privacy redaction
  - **Mosaic pixelation** (`pixelate_region`)
  - **Spotlight dimming** (`dim_outside_region`)
  - **Border auto-trim** (`detect_trim_bounds`)
  - **Frame stability diffing** (`compute_frame_diff_bp`)
  - **Streaming PDF 1.4 writer** (`pdf.rs`) embedding raw `/DCTDecode` JPEG streams with byte-exact `xref` tables — zero third-party PDF library bloat!

---

## Features

- **Capture Modes:** Full Page (`Alt+Shift+P`), Visible Area (`Alt+Shift+V`), and Interactive Region Selection (`Alt+Shift+S`, Shadow-DOM isolated overlay).
- **Smart Scrolling:** Handles both document scrolling and inner scrollable containers (dashboards, SPAs), temporarily suppresses scrollbars & smooth scrolling, and **always restores** page state cleanly.
- **Smart Sticky/Fixed Elements:** Keeps headers on the first frame only and footers on the final frame only (`Smart` / `Hide all` / `Leave untouched`).
- **Built-in Editor (100% Free):** Select/Pan, Crop, **WASM Auto-Trim**, Rectangle (outline/fill), Arrow, Line, Freehand Pen, Highlighter, Text, Numbered Step Callouts (`1, 2, 3…`), **WASM Blur**, **WASM Pixelate**, **WASM Spotlight**, Undo/Redo, Zoom (`Fit`, `-`, `+`), Inline Rename.
- **Exports:** Copy PNG to clipboard, download **PNG**, **JPG**, or multi-page **PDF 1.4** (`A4`, `Letter`, `Legal`, `Tabloid`, or `Auto-fit`; Portrait/Landscape; custom margins; optional URL/date/page-number footer).
- **Options Page:** Theme (`System`/`Light`/`Dark`), filename template with live preview & tokens (`{title}`, `{domain}`, `{date}`, `{time}`, `{timestamp}`, `{mode}`, `{width}`, `{height}`), download subfolder, PDF defaults, capture tuning, settings JSON export/import, and a live **Rust/WASM Benchmark**.
- **Local Capture Gallery:** Searchable IndexedDB history with thumbnails, mode filter, quick reopen in editor, PNG download, and delete.

---

## Build & Install (Unpacked in Chrome / Edge / Brave / Arc)

### Prerequisites
- [Node.js](https://nodejs.org/) >= 20
- [Rust](https://rustup.rs/) with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- Python 3 (only for regenerating icons; already zero-dependency)

### Build
```bash
npm run build
```
This compiles `engine/` to `wasm32-unknown-unknown --release`, generates crisp PNG icons if missing, and writes the ready-to-load extension into `dist/`.

### Load in Chrome
1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked**
4. Select the `dist/` folder inside this repository
5. Pin **ClickSite** to your toolbar and press `Alt+Shift+P` on any webpage!

---

## Testing & Verification

```bash
npm run test:rust   # Rust unit tests (overlap, trim, blur, pixelate, spotlight, PDF 1.4)
npm run test:js     # Node integration tests (live WASM binary + settings/filename helpers)
npm run check       # cargo clippy -D warnings + full build + all tests
```

---

## Project Structure

```
clicksite/
├── manifest.json                 # Chrome Manifest V3 (minimal permissions + wasm-unsafe-eval)
├── engine/                       # Zero-dependency Rust crate → WebAssembly
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs                # Seam matcher, auto-trim, blur, pixelate, spotlight, C ABI
│       └── pdf.rs                # Pure-Rust multi-page PDF 1.4 writer (/DCTDecode)
├── src/
│   ├── background/
│   │   └── service-worker.js     # MV3 orchestrator, rate-limit throttle, commands
│   ├── content/
│   │   └── capture-agent.js      # Smart scrolling, sticky hiding, Shadow-DOM region selector
│   ├── lib/
│   │   ├── wasm-engine.js        # Zero-copy JS ↔ WASM bridge + live benchmark
│   │   ├── db.js                 # IndexedDB capture history, blobs & transfer sessions
│   │   └── settings.js           # Preferences, filename formatter, PDF paper metrics
│   ├── ui/
│   │   └── styles.css            # Modern Light & Dark design system
│   ├── popup/                    # Toolbar popup with live capture progress & recents
│   ├── editor/                   # Full-page viewer, WASM stitcher & annotation studio
│   ├── options/                  # Tabbed settings page + live WASM benchmark
│   └── history/                  # Searchable capture gallery
├── scripts/
│   ├── build.mjs                 # Reproducible build → dist/
│   └── generate-icons.py         # Zero-dep supersampled PNG icon generator
├── tests/
│   ├── wasm-engine.test.mjs      # Live WASM binary integration tests
│   └── settings.test.mjs         # Settings, domain & filename unit tests
└── icons/                        # icon16/32/48/128.png
```

---

## License

[MIT](./LICENSE) — free to use, modify, fork, and publish.
