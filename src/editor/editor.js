import {
  applyTheme,
  extractDomain,
  formatBytes,
  formatFilename,
  getPdfPageMetrics,
  loadSettings,
} from '../lib/settings.js';
import {
  deleteCapture,
  deleteSession,
  generateId,
  getCapture,
  getSession,
  listCaptures,
  saveCapture,
  updateCaptureImage,
  updateCaptureMeta,
} from '../lib/db.js';
import { loadWasmEngine } from '../lib/wasm-engine.js';

const MAX_CANVAS_HEIGHT = 24000; // Per-slice canvas cap so Chromium GPUs never blank out
const PDF_SLICE_RATIO = 1.414; // Slice tall images gracefully into page-proportioned bands
let extraSlices = []; // Stacked canvases holding everything beyond 24,000px (zero pixels dropped!)
let totalFullHeight = 0;

const loader = document.getElementById('loader');
const loaderTitle = document.getElementById('loader-title');
const loaderSub = document.getElementById('loader-sub');
const mainCanvas = document.getElementById('main-canvas');
const overlayCanvas = document.getElementById('overlay-canvas');
const mainCtx = mainCanvas.getContext('2d', { willReadFrequently: true });
const overlayCtx = overlayCanvas.getContext('2d');
const stage = document.getElementById('canvas-stage');
const viewport = document.getElementById('viewport');

const titleInput = document.getElementById('title-input');
const dimsBadge = document.getElementById('dims-badge');
const wasmBadge = document.getElementById('wasm-badge');
const zoomLabel = document.getElementById('zoom-label');
const styleBar = document.getElementById('style-bar');
const cropBar = document.getElementById('crop-bar');
const cropDims = document.getElementById('crop-dims');
const inspector = document.getElementById('inspector');
const toastEl = document.getElementById('toast');

let settings = null;
let wasm = null;
let meta = null;
let zoom = 1;
let activeTool = 'select';
let activeColor = '#ef4444';
let strokeSize = 4;
let fillShape = false;
let stepCounter = 1;

let undoStack = [];
let redoStack = [];
const MAX_HISTORY_SNAPSHOTS = 15;

let drawing = false;
let panning = false;
let panOrigin = null;
let startPt = null;
let currentPt = null;
let freehandPts = [];
let cropRect = null;
let activeTextEl = null;
let persistTimer = null;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode captured image tile'));
    img.src = src;
  });
}

function canvasToBlob(canvas, type = 'image/png', quality = 0.92) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Canvas export failed'))),
      type,
      quality,
    );
  });
}

function generateThumbnail(canvas) {
  const maxW = 360;
  const maxH = 240;
  const tw = Math.min(maxW, canvas.width);
  const scale = tw / Math.max(1, canvas.width);
  const th = Math.min(maxH, Math.max(1, Math.round(canvas.height * scale)));
  const srcH = Math.min(canvas.height, Math.round(th / scale));

  const thumb = document.createElement('canvas');
  thumb.width = tw;
  thumb.height = th;
  const ctx = thumb.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, canvas.width, srcH, 0, 0, tw, th);
  return thumb.toDataURL('image/jpeg', 0.86);
}

function getAllCanvases() {
  return [mainCanvas, ...extraSlices];
}

function clearExtraSlices() {
  for (const c of extraSlices) c.remove();
  extraSlices = [];
}

function updateDimsUi() {
  const fullH = totalFullHeight || mainCanvas.height;
  const sliceNote = extraSlices.length ? ` (${extraSlices.length + 1} parts)` : '';
  dimsBadge.textContent = `${mainCanvas.width} × ${fullH} px${sliceNote}`;
  document.getElementById('info-dims').textContent = `${mainCanvas.width} × ${fullH} px${sliceNote}`;
  if (meta) {
    meta.width = mainCanvas.width;
    meta.height = fullH;
  }
}

function setZoom(nextZoom) {
  zoom = Math.max(0.1, Math.min(4, nextZoom));
  const dw = Math.round(mainCanvas.width * zoom);
  const fullH = totalFullHeight || mainCanvas.height;
  const dh = Math.round(fullH * zoom);
  stage.style.width = `${dw}px`;
  stage.style.height = `${dh}px`;
  mainCanvas.style.width = `${dw}px`;
  mainCanvas.style.height = `${Math.round(mainCanvas.height * zoom)}px`;
  overlayCanvas.style.width = `${dw}px`;
  overlayCanvas.style.height = `${Math.round(mainCanvas.height * zoom)}px`;
  for (const c of extraSlices) {
    c.style.width = `${dw}px`;
    c.style.height = `${Math.round(c.height * zoom)}px`;
  }
  zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
}

function fitWidth() {
  const availW = Math.max(240, viewport.clientWidth - 64);
  const dpr = window.devicePixelRatio || 1;
  // On Retina/HiDPI displays, snap to exact 1/dpr (e.g., 50% on 2x) when it fits comfortably
  // so every single pixel averages cleanly with zero blurry fractional text!
  const nativeCssZoom = 1 / dpr;
  if (mainCanvas.width * nativeCssZoom <= availW && dpr > 1) {
    setZoom(nativeCssZoom);
    return;
  }
  const target = mainCanvas.width > availW ? availW / mainCanvas.width : Math.min(1, availW / mainCanvas.width);
  setZoom(target);
}

function populateInspector() {
  if (!meta) return;
  titleInput.value = meta.title || 'ClickSite Capture';
  document.title = `${titleInput.value} — ClickSite`;
  updateDimsUi();
  document.getElementById('info-mode').textContent =
    meta.mode === 'full'
      ? 'Full Page'
      : meta.mode === 'region'
        ? 'Region'
        : meta.mode === 'screen'
          ? 'Screen / Tab'
          : 'Visible Area';
  document.getElementById('info-tiles').textContent = `${meta.tileCount || 1}`;
  document.getElementById('info-duration').textContent = `${((meta.durationMs || 0) / 1000).toFixed(2)}s`;
  document.getElementById('info-wasm').textContent = wasm
    ? `${(meta.wasmMs || 0).toFixed(1)} ms (v1.0)`
    : 'Unavailable';
  document.getElementById('info-scroller').textContent =
    meta.scrollType === 'inner-container'
      ? 'Inner container'
      : meta.scrollType === 'region'
        ? 'Selection'
        : meta.scrollType === 'viewport'
          ? 'Viewport'
          : 'Document';
  document.getElementById('info-dpr').textContent = `${(meta.dpr || 1).toFixed(2)}×`;
  document.getElementById('info-date').textContent = new Date(meta.createdAt || Date.now()).toLocaleString();
  const urlEl = document.getElementById('info-url');
  urlEl.textContent = meta.url || '—';
  urlEl.href = meta.url || '#';

  if (wasm) {
    wasmBadge.textContent = `WASM ${(meta.wasmMs || 0).toFixed(1)}ms`;
    wasmBadge.classList.remove('hidden');
  }
}

async function stitchSession(session) {
  const tiles = session.tiles || [];
  if (!tiles.length) throw new Error('Capture session has no image tiles.');

  loaderTitle.textContent = tiles.length > 1 ? `Stitching ${tiles.length} sections…` : 'Preparing capture…';
  const wasmStart = performance.now();
  let wasmTimeMs = 0;

  // Decode tiles sequentially to keep memory peak tight.
  const firstImg = await loadImage(tiles[0].dataUrl);

  // Single-shot Visible, Screen, or Region mode (1:1 lossless pixels).
  if (session.mode === 'region' && session.cropRect) {
    const r = session.cropRect;
    const scaleX = firstImg.width / Math.max(1, session.totalWidth || firstImg.width / (session.dpr || 1));
    const scaleY = firstImg.height / Math.max(1, session.totalHeight || firstImg.height / (session.dpr || 1));
    const sx = Math.max(0, Math.round(r.x * scaleX));
    const sy = Math.max(0, Math.round(r.y * scaleY));
    const sw = Math.max(1, Math.min(firstImg.width - sx, Math.round(r.w * scaleX)));
    const sh = Math.max(1, Math.min(firstImg.height - sy, Math.round(r.h * scaleY)));
    mainCanvas.width = sw;
    mainCanvas.height = sh;
    overlayCanvas.width = sw;
    overlayCanvas.height = sh;
    mainCtx.imageSmoothingEnabled = false;
    mainCtx.drawImage(firstImg, sx, sy, sw, sh, 0, 0, sw, sh);
    return { wasmMs: 0, width: sw, height: sh, tileCount: 1 };
  }

  if (tiles.length === 1 || session.mode === 'visible' || session.mode === 'screen') {
    mainCanvas.width = firstImg.width;
    mainCanvas.height = firstImg.height;
    overlayCanvas.width = firstImg.width;
    overlayCanvas.height = firstImg.height;
    mainCtx.imageSmoothingEnabled = false;
    mainCtx.drawImage(firstImg, 0, 0);
    return { wasmMs: 0, width: firstImg.width, height: firstImg.height, tileCount: 1 };
  }

  // Full-page multi-tile stitching with bit-exact 1:1 copying (zero resampling blur!).
  const firstTile = tiles[0];
  const isFullWindowCapture =
    session.scrollType !== 'inner-container' &&
    (!firstTile.offsetX || firstTile.offsetX === 0) &&
    (!firstTile.offsetY || firstTile.offsetY === 0);

  let srcX = 0;
  let srcY = 0;
  let cropW = firstImg.width;
  let cropH = firstImg.height;
  let baseScaleY = firstImg.height / Math.max(1, firstTile.windowHeight || firstTile.viewportHeight || firstImg.height);

  if (!isFullWindowCapture) {
    const scaleX = firstImg.width / Math.max(1, firstTile.windowWidth || firstTile.viewportWidth || firstImg.width);
    const scaleY = baseScaleY;
    srcX = Math.max(0, Math.round((firstTile.offsetX || 0) * scaleX));
    srcY = Math.max(0, Math.round((firstTile.offsetY || 0) * scaleY));
    cropW = Math.min(firstImg.width - srcX, Math.round((firstTile.viewportWidth || firstImg.width / scaleX) * scaleX));
    cropH = Math.min(firstImg.height - srcY, Math.round((firstTile.viewportHeight || firstImg.height / scaleY) * scaleY));
  }

  const drawPlacements = [{ img: firstImg, sx: srcX, sy: srcY, sw: cropW, sh: cropH, dy: 0 }];
  let totalH = cropH;

  // Scratch canvas for fast boundary RGBA extraction.
  const bandCanvas = document.createElement('canvas');
  const bandCtx = bandCanvas.getContext('2d', { willReadFrequently: true });

  let prevCanvas = document.createElement('canvas');
  prevCanvas.width = cropW;
  prevCanvas.height = cropH;
  const prevCtx = prevCanvas.getContext('2d');
  prevCtx.imageSmoothingEnabled = false;
  prevCtx.drawImage(firstImg, srcX, srcY, cropW, cropH, 0, 0, cropW, cropH);

  for (let i = 1; i < tiles.length; i += 1) {
    loaderSub.textContent = `Aligning seam ${i} of ${tiles.length - 1} with Rust/WASM…`;
    const tile = tiles[i];
    const prevTile = tiles[i - 1];
    const img = await loadImage(tile.dataUrl);

    let tsx = 0;
    let tsy = 0;
    let tsw = Math.min(img.width, cropW);
    let tsh = img.height;
    const tScaleY = isFullWindowCapture
      ? baseScaleY
      : img.height / Math.max(1, tile.windowHeight || tile.viewportHeight || img.height);

    if (!isFullWindowCapture) {
      const tScaleX = img.width / Math.max(1, tile.windowWidth || tile.viewportWidth || img.width);
      tsx = Math.max(0, Math.round((tile.offsetX || 0) * tScaleX));
      tsy = Math.max(0, Math.round((tile.offsetY || 0) * tScaleY));
      tsw = Math.min(img.width - tsx, Math.round((tile.viewportWidth || img.width / tScaleX) * tScaleX), cropW);
      tsh = Math.min(img.height - tsy, Math.round((tile.viewportHeight || img.height / tScaleY) * tScaleY));
    }

    const deltaScrollPx = Math.round((tile.scrollY - prevTile.scrollY) * tScaleY);
    let expectedOverlap = Math.max(0, prevCanvas.height - deltaScrollPx);
    let actualOverlap = expectedOverlap;

    if (wasm && session.wasmSeamAlign && expectedOverlap >= 8 && expectedOverlap < Math.min(prevCanvas.height, tsh)) {
      const searchRadius = Math.min(96, Math.max(28, Math.round(expectedOverlap * 0.6)));
      const bandH = Math.min(prevCanvas.height, tsh, expectedOverlap + searchRadius + 16);

      // Extract bottom band of previous frame and top band of current frame.
      bandCanvas.width = cropW;
      bandCanvas.height = bandH;
      bandCtx.clearRect(0, 0, cropW, bandH);
      bandCtx.drawImage(prevCanvas, 0, prevCanvas.height - bandH, cropW, bandH, 0, 0, cropW, bandH);
      const prevRgba = bandCtx.getImageData(0, 0, cropW, bandH).data;

      bandCtx.clearRect(0, 0, cropW, bandH);
      bandCtx.drawImage(img, tsx, tsy, cropW, bandH, 0, 0, cropW, bandH);
      const currRgba = bandCtx.getImageData(0, 0, cropW, bandH).data;

      const t0 = performance.now();
      const match = wasm.findVerticalOverlap(
        new Uint8Array(prevRgba.buffer, prevRgba.byteOffset, prevRgba.byteLength),
        cropW,
        bandH,
        new Uint8Array(currRgba.buffer, currRgba.byteOffset, currRgba.byteLength),
        cropW,
        bandH,
        expectedOverlap,
        searchRadius,
      );
      wasmTimeMs += performance.now() - t0;

      // Only trust near-exact seam matches within ±24px of expected scroll delta so
      // repeating cards/rows can NEVER swallow real content.
      if (
        match.overlap > 0 &&
        match.scoreMadX100 <= 350 &&
        Math.abs(match.overlap - expectedOverlap) <= 24
      ) {
        actualOverlap = match.overlap;
      }
    }

    const advanceY = Math.max(1, tsh - actualOverlap);
    drawPlacements.push({
      img,
      sx: tsx,
      sy: tsy + actualOverlap,
      sw: Math.min(tsw, cropW),
      sh: Math.max(1, tsh - actualOverlap),
      dy: totalH,
    });
    totalH += advanceY;

    // Update rolling prevCanvas
    prevCanvas.width = cropW;
    prevCanvas.height = tsh;
    const pCtx = prevCanvas.getContext('2d');
    pCtx.imageSmoothingEnabled = false;
    pCtx.drawImage(img, tsx, tsy, tsw, tsh, 0, 0, tsw, tsh);
  }

  // Render across 1 or more stacked lossless canvases so ZERO pixels are dropped on ultra-tall pages!
  clearExtraSlices();
  totalFullHeight = totalH;
  const firstSliceH = Math.min(totalH, MAX_CANVAS_HEIGHT);
  mainCanvas.width = cropW;
  mainCanvas.height = firstSliceH;
  overlayCanvas.width = cropW;
  overlayCanvas.height = firstSliceH;
  mainCtx.imageSmoothingEnabled = false;
  mainCtx.fillStyle = '#ffffff';
  mainCtx.fillRect(0, 0, cropW, firstSliceH);

  const sliceList = [{ canvas: mainCanvas, ctx: mainCtx, y0: 0, h: firstSliceH }];
  for (let y = MAX_CANVAS_HEIGHT; y < totalH; y += MAX_CANVAS_HEIGHT) {
    const sh = Math.min(MAX_CANVAS_HEIGHT, totalH - y);
    const c = document.createElement('canvas');
    c.width = cropW;
    c.height = sh;
    c.style.display = 'block';
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cropW, sh);
    stage.appendChild(c);
    extraSlices.push(c);
    sliceList.push({ canvas: c, ctx, y0: y, h: sh });
  }

  for (const p of drawPlacements) {
    const pEnd = p.dy + p.sh;
    for (const sl of sliceList) {
      const sEnd = sl.y0 + sl.h;
      const ovStart = Math.max(p.dy, sl.y0);
      const ovEnd = Math.min(pEnd, sEnd);
      if (ovEnd <= ovStart) continue;
      const drawH = ovEnd - ovStart;
      const srcOffset = ovStart - p.dy;
      const dstY = ovStart - sl.y0;
      sl.ctx.drawImage(p.img, p.sx, p.sy + srcOffset, p.sw, drawH, 0, dstY, p.sw, drawH);
    }
  }

  if (!wasmTimeMs && wasm) {
    wasmTimeMs = Math.max(0.1, performance.now() - wasmStart);
  }
  return { wasmMs: wasmTimeMs, width: cropW, height: totalH, tileCount: tiles.length };
}

async function persistCurrentCapture(isNew = false) {
  if (!meta) return;
  try {
    const canvases = getAllCanvases();
    const blobs = [];
    let byteSize = 0;
    for (const c of canvases) {
      const b = await canvasToBlob(c, 'image/png');
      blobs.push(b);
      byteSize += b.size;
    }
    const thumb = generateThumbnail(mainCanvas);
    meta.thumbnail = thumb;
    meta.byteSize = byteSize;
    meta.width = mainCanvas.width;
    meta.height = totalFullHeight || mainCanvas.height;
    meta.updatedAt = Date.now();
    if (isNew) {
      if (settings.saveHistory) {
        await saveCapture(meta, blobs, settings.maxHistoryItems);
      }
    } else if (settings.saveHistory) {
      await updateCaptureImage(meta.id, blobs, {
        title: meta.title,
        thumbnail: meta.thumbnail,
        byteSize: meta.byteSize,
        width: meta.width,
        height: meta.height,
        updatedAt: meta.updatedAt,
        hasEdits: true,
      });
    }
  } catch (err) {
    console.warn('Could not persist capture:', err);
  }
}

function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => persistCurrentCapture(false), 600);
}

// =========================================================================
// Undo / Redo Snapshot Management
// =========================================================================

function updateUndoRedoButtons() {
  document.getElementById('btn-undo').disabled = undoStack.length === 0;
  document.getElementById('btn-redo').disabled = redoStack.length === 0;
}

function captureSnapshot() {
  // Store lightweight ImageData only when total buffer <= ~64MB to stay snappy.
  const bytes = mainCanvas.width * mainCanvas.height * 4;
  if (bytes > 68 * 1024 * 1024) {
    return null;
  }
  return {
    width: mainCanvas.width,
    height: mainCanvas.height,
    data: mainCtx.getImageData(0, 0, mainCanvas.width, mainCanvas.height),
  };
}

function pushUndoSnapshot() {
  const snap = captureSnapshot();
  if (!snap) return;
  undoStack.push(snap);
  if (undoStack.length > MAX_HISTORY_SNAPSHOTS) undoStack.shift();
  redoStack = [];
  updateUndoRedoButtons();
}

function restoreSnapshot(snap) {
  if (!snap) return;
  mainCanvas.width = snap.width;
  mainCanvas.height = snap.height;
  overlayCanvas.width = snap.width;
  overlayCanvas.height = snap.height;
  mainCtx.putImageData(snap.data, 0, 0);
  totalFullHeight = mainCanvas.height + extraSlices.reduce((acc, c) => acc + c.height, 0);
  updateDimsUi();
  setZoom(zoom);
  schedulePersist();
}

function undo() {
  if (!undoStack.length) return;
  const current = captureSnapshot();
  if (current) redoStack.push(current);
  const prev = undoStack.pop();
  restoreSnapshot(prev);
  updateUndoRedoButtons();
  showToast('Undid last change');
}

function redo() {
  if (!redoStack.length) return;
  const current = captureSnapshot();
  if (current) undoStack.push(current);
  const next = redoStack.pop();
  restoreSnapshot(next);
  updateUndoRedoButtons();
  showToast('Redid change');
}

// =========================================================================
// Annotation Tools & Rust/WASM Image Filters
// =========================================================================

function setActiveTool(tool) {
  activeTool = tool;
  cropRect = null;
  cropBar.classList.add('hidden');
  clearOverlay();
  commitPendingText();

  document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });

  const needsStyle = ['rect', 'ellipse', 'arrow', 'line', 'pen', 'highlight', 'text', 'step', 'blur', 'pixelate', 'spotlight'].includes(tool);
  styleBar.classList.toggle('hidden', !needsStyle);
  document.getElementById('fill-toggle-wrap').classList.toggle('hidden', tool !== 'rect' && tool !== 'ellipse');

  const strengthLabel = document.getElementById('strength-label');
  const strengthRange = document.getElementById('strength-range');
  if (tool === 'blur') {
    strengthLabel.textContent = 'Blur';
    strengthRange.min = 3;
    strengthRange.max = 22;
    strengthRange.value = Math.min(22, Math.max(3, strokeSize * 2));
  } else if (tool === 'pixelate') {
    strengthLabel.textContent = 'Block';
    strengthRange.min = 6;
    strengthRange.max = 36;
    strengthRange.value = Math.min(36, Math.max(8, strokeSize * 3));
  } else if (tool === 'spotlight') {
    strengthLabel.textContent = 'Dim %';
    strengthRange.min = 25;
    strengthRange.max = 88;
    strengthRange.value = 62;
  } else if (tool === 'text') {
    strengthLabel.textContent = 'Font';
    strengthRange.min = 14;
    strengthRange.max = 64;
    strengthRange.value = Math.max(18, strokeSize * 4);
  } else {
    strengthLabel.textContent = 'Size';
    strengthRange.min = 2;
    strengthRange.max = 20;
    strengthRange.value = Math.min(20, strokeSize);
  }
  document.getElementById('strength-val').textContent = strengthRange.value;

  overlayCanvas.style.cursor = tool === 'select' ? 'grab' : tool === 'text' ? 'text' : 'crosshair';
}

function getCanvasPoint(e) {
  const rect = overlayCanvas.getBoundingClientRect();
  const sx = overlayCanvas.width / Math.max(1, rect.width);
  const sy = overlayCanvas.height / Math.max(1, rect.height);
  return {
    x: Math.max(0, Math.min(overlayCanvas.width, (e.clientX - rect.left) * sx)),
    y: Math.max(0, Math.min(overlayCanvas.height, (e.clientY - rect.top) * sy)),
  };
}

function normalizeRect(a, b) {
  const x = Math.round(Math.min(a.x, b.x));
  const y = Math.round(Math.min(a.y, b.y));
  const w = Math.round(Math.abs(b.x - a.x));
  const h = Math.round(Math.abs(b.y - a.y));
  return { x, y, w, h };
}

function clearOverlay() {
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
}

function drawArrow(ctx, a, b, color, width) {
  const headLen = Math.max(12, width * 3.8);
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x - Math.cos(angle) * headLen * 0.45, b.y - Math.sin(angle) * headLen * 0.45);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x - headLen * Math.cos(angle - Math.PI / 6), b.y - headLen * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(b.x - headLen * Math.cos(angle + Math.PI / 6), b.y - headLen * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawStepBadge(ctx, pt, num, color, size) {
  const r = Math.max(16, size * 3.4);
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.28)';
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 3;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = Math.max(2, r * 0.14);
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = color === '#ffffff' ? '#0f172a' : '#ffffff';
  ctx.font = `700 ${Math.round(r * 1.05)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(num), pt.x, pt.y + 1);
  ctx.restore();
}

function renderAnnotation(ctx, tool, a, b, opts = {}) {
  const color = opts.color || activeColor;
  const width = Number(document.getElementById('strength-range').value) || strokeSize;

  if (tool === 'rect') {
    const r = normalizeRect(a, b);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    if (fillShape) {
      ctx.fillStyle = `${color}38`;
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    ctx.restore();
  } else if (tool === 'ellipse') {
    const r = normalizeRect(a, b);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(1, r.w / 2), Math.max(1, r.h / 2), 0, 0, Math.PI * 2);
    if (fillShape) {
      ctx.fillStyle = `${color}38`;
      ctx.fill();
    }
    ctx.stroke();
    ctx.restore();
  } else if (tool === 'arrow') {
    drawArrow(ctx, a, b, color, width);
  } else if (tool === 'line') {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  } else if (tool === 'pen' || tool === 'highlight') {
    const pts = opts.points || freehandPts;
    if (pts.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = tool === 'highlight' ? Math.max(18, width * 4) : width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (tool === 'highlight') ctx.globalAlpha = 0.34;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i += 1) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

function drawCropOverlay(r) {
  clearOverlay();
  if (!r || r.w < 4 || r.h < 4) return;
  overlayCtx.save();
  overlayCtx.fillStyle = 'rgba(9, 13, 22, 0.5)';
  overlayCtx.fillRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  overlayCtx.clearRect(r.x, r.y, r.w, r.h);
  overlayCtx.strokeStyle = '#ffffff';
  overlayCtx.lineWidth = Math.max(2, 2 / zoom);
  overlayCtx.strokeRect(r.x, r.y, r.w, r.h);
  overlayCtx.strokeStyle = 'rgba(0,0,0,0.55)';
  overlayCtx.lineWidth = Math.max(1, 1 / zoom);
  overlayCtx.strokeRect(r.x + 1, r.y + 1, Math.max(0, r.w - 2), Math.max(0, r.h - 2));
  overlayCtx.restore();
  cropDims.textContent = `Crop: ${r.w} × ${r.h} px`;
  cropBar.classList.remove('hidden');
}

function applyCropRect(r) {
  if (!r || r.w < 8 || r.h < 8) return;
  const x = Math.max(0, Math.min(mainCanvas.width - 1, r.x));
  const y = Math.max(0, Math.min(mainCanvas.height - 1, r.y));
  const w = Math.max(1, Math.min(mainCanvas.width - x, r.w));
  const h = Math.max(1, Math.min(mainCanvas.height - y, r.h));
  pushUndoSnapshot();
  const data = mainCtx.getImageData(x, y, w, h);
  mainCanvas.width = w;
  mainCanvas.height = h;
  overlayCanvas.width = w;
  overlayCanvas.height = h;
  mainCtx.putImageData(data, 0, 0);
  cropRect = null;
  cropBar.classList.add('hidden');
  clearOverlay();
  totalFullHeight = mainCanvas.height + extraSlices.reduce((acc, c) => acc + c.height, 0);
  updateDimsUi();
  setZoom(zoom);
  schedulePersist();
  showToast(`Cropped to ${w} × ${h} px`);
}

function runAutoTrim() {
  if (!wasm) {
    showToast('WASM engine not ready');
    return;
  }
  const t0 = performance.now();
  const imgData = mainCtx.getImageData(0, 0, mainCanvas.width, mainCanvas.height);
  const bytes = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
  const bounds = wasm.detectTrimBounds(bytes, mainCanvas.width, mainCanvas.height, 6);
  const elapsed = (performance.now() - t0).toFixed(1);
  if (!bounds) {
    showToast(`No uniform borders found (${elapsed}ms)`);
    return;
  }
  applyCropRect(bounds);
  showToast(`Auto-trimmed to ${bounds.w}×${bounds.h} in ${elapsed}ms (WASM)`);
}

function applyWasmFilter(tool, r) {
  if (!r || r.w < 4 || r.h < 4) return;
  if (!wasm) {
    showToast('Rust/WASM engine unavailable');
    return;
  }
  const strength = Number(document.getElementById('strength-range').value) || 10;
  pushUndoSnapshot();
  const t0 = performance.now();

  if (tool === 'spotlight') {
    const imgData = mainCtx.getImageData(0, 0, mainCanvas.width, mainCanvas.height);
    wasm.dimOutsideRegion(imgData, r, strength);
    mainCtx.putImageData(imgData, 0, 0);
  } else {
    // Only extract & send the affected ROI to WASM for ultra-fast redaction!
    const x = Math.max(0, r.x);
    const y = Math.max(0, r.y);
    const w = Math.min(mainCanvas.width - x, r.w);
    const h = Math.min(mainCanvas.height - y, r.h);
    const imgData = mainCtx.getImageData(x, y, w, h);
    if (tool === 'pixelate') {
      wasm.pixelateRegion(imgData, { x: 0, y: 0, w, h }, strength);
    } else {
      wasm.boxBlurRegion(imgData, { x: 0, y: 0, w, h }, strength, 3);
    }
    mainCtx.putImageData(imgData, x, y);
  }

  const ms = (performance.now() - t0).toFixed(1);
  schedulePersist();
  showToast(`${tool === 'blur' ? 'Blurred' : tool === 'pixelate' ? 'Pixelated' : 'Spotlighted'} in ${ms}ms (WASM)`);
}

function commitPendingText() {
  if (!activeTextEl) return;
  const el = activeTextEl;
  activeTextEl = null;
  const text = el.value.trim();
  if (text) {
    const x = parseFloat(el.dataset.cx);
    const y = parseFloat(el.dataset.cy);
    const fontSize = parseFloat(el.dataset.size) || 24;
    pushUndoSnapshot();
    mainCtx.save();
    mainCtx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    mainCtx.textBaseline = 'top';
    mainCtx.shadowColor = 'rgba(0,0,0,0.3)';
    mainCtx.shadowBlur = 4;
    mainCtx.fillStyle = el.dataset.color || activeColor;
    mainCtx.fillText(text, x, y);
    mainCtx.restore();
    schedulePersist();
  }
  el.remove();
}

function openInlineTextInput(pt) {
  commitPendingText();
  const fontSize = Number(document.getElementById('strength-range').value) || 24;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-text-editor';
  input.placeholder = 'Type label…';
  input.style.left = `${Math.round(pt.x * zoom)}px`;
  input.style.top = `${Math.round(pt.y * zoom)}px`;
  input.style.fontSize = `${Math.max(12, Math.round(fontSize * zoom))}px`;
  input.dataset.cx = String(pt.x);
  input.dataset.cy = String(pt.y);
  input.dataset.size = String(fontSize);
  input.dataset.color = activeColor;
  stage.appendChild(input);
  activeTextEl = input;
  setTimeout(() => input.focus(), 0);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitPendingText();
    if (e.key === 'Escape') {
      input.value = '';
      commitPendingText();
    }
  });
  input.addEventListener('blur', () => commitPendingText());
}

// Pointer handlers on overlay canvas
overlayCanvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;

  if (activeTool === 'select') {
    panning = true;
    panOrigin = {
      x: e.clientX,
      y: e.clientY,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
    };
    overlayCanvas.style.cursor = 'grabbing';
    overlayCanvas.setPointerCapture(e.pointerId);
    return;
  }

  const pt = getCanvasPoint(e);

  if (activeTool === 'step') {
    pushUndoSnapshot();
    const size = Number(document.getElementById('strength-range').value) || 4;
    drawStepBadge(mainCtx, pt, stepCounter, activeColor, size);
    stepCounter += 1;
    schedulePersist();
    return;
  }

  if (activeTool === 'text') {
    openInlineTextInput(pt);
    return;
  }

  drawing = true;
  startPt = pt;
  currentPt = pt;
  freehandPts = [pt];
  overlayCanvas.setPointerCapture(e.pointerId);
});

overlayCanvas.addEventListener('pointermove', (e) => {
  if (panning && panOrigin) {
    viewport.scrollLeft = panOrigin.scrollLeft - (e.clientX - panOrigin.x);
    viewport.scrollTop = panOrigin.scrollTop - (e.clientY - panOrigin.y);
    return;
  }
  if (!drawing) return;
  currentPt = getCanvasPoint(e);
  if (activeTool === 'pen' || activeTool === 'highlight') {
    freehandPts.push(currentPt);
  }
  if (activeTool === 'crop') {
    drawCropOverlay(normalizeRect(startPt, currentPt));
  } else if (['blur', 'pixelate', 'spotlight'].includes(activeTool)) {
    clearOverlay();
    const r = normalizeRect(startPt, currentPt);
    overlayCtx.save();
    overlayCtx.strokeStyle = '#0a0a0a';
    overlayCtx.fillStyle = 'rgba(0, 0, 0, 0.12)';
    overlayCtx.lineWidth = Math.max(2, 2 / zoom);
    overlayCtx.setLineDash([6, 4]);
    overlayCtx.fillRect(r.x, r.y, r.w, r.h);
    overlayCtx.strokeRect(r.x, r.y, r.w, r.h);
    overlayCtx.restore();
  } else {
    clearOverlay();
    renderAnnotation(overlayCtx, activeTool, startPt, currentPt);
  }
});

overlayCanvas.addEventListener('pointerup', (e) => {
  if (panning) {
    panning = false;
    panOrigin = null;
    overlayCanvas.releasePointerCapture(e.pointerId);
    overlayCanvas.style.cursor = 'grab';
    return;
  }
  if (!drawing) return;
  drawing = false;
  overlayCanvas.releasePointerCapture(e.pointerId);
  currentPt = getCanvasPoint(e);

  if (activeTool === 'crop') {
    const r = normalizeRect(startPt, currentPt);
    if (r.w >= 8 && r.h >= 8) {
      cropRect = r;
      drawCropOverlay(r);
    } else {
      cropRect = null;
      cropBar.classList.add('hidden');
      clearOverlay();
    }
    return;
  }

  clearOverlay();

  if (['blur', 'pixelate', 'spotlight'].includes(activeTool)) {
    const r = normalizeRect(startPt, currentPt);
    applyWasmFilter(activeTool, r);
    return;
  }

  // Skip accidental tiny clicks without dragging so Undo stays clean.
  const dist = Math.hypot(currentPt.x - startPt.x, currentPt.y - startPt.y);
  if (dist < 3 && freehandPts.length < 3) {
    return;
  }

  pushUndoSnapshot();
  renderAnnotation(mainCtx, activeTool, startPt, currentPt);
  schedulePersist();
});

// Ctrl/Cmd + Wheel smooth zoom inside viewport.
viewport.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    setZoom(zoom * factor);
  },
  { passive: false },
);

// =========================================================================
// Exports: Clipboard, PNG, JPG, and Rust/WASM Multi-Page PDF 1.4
// =========================================================================

async function triggerDownloadUrl(url, filename) {
  const res = await chrome.runtime
    .sendMessage({
      type: 'DOWNLOAD_URL',
      url,
      filename,
      subfolder: settings?.downloadSubfolder || '',
    })
    .catch(() => null);
  if (!res?.ok) {
    // Fallback to standard anchor download.
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
  }
}

function getScaledCanvas(srcCanvas, scaleMode = 'original') {
  let factor = 1;
  if (scaleMode === 'half') factor = 0.5;
  else if (scaleMode === '1920' && srcCanvas.width > 1920) factor = 1920 / srcCanvas.width;
  else if (scaleMode === '1280' && srcCanvas.width > 1280) factor = 1280 / srcCanvas.width;

  if (Math.abs(factor - 1) < 0.001) return srcCanvas;

  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(srcCanvas.width * factor));
  out.height = Math.max(1, Math.round(srcCanvas.height * factor));
  const ctx = out.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcCanvas, 0, 0, out.width, out.height);
  return out;
}

async function exportImage(ext = 'png', overrideQuality = null, scaleMode = 'original', customFilename = '') {
  const mime =
    ext === 'jpg'
      ? 'image/jpeg'
      : ext === 'webp'
        ? 'image/webp'
        : 'image/png';
  const quality =
    overrideQuality !== null ? overrideQuality : (settings?.jpegQuality || 98) / 100;
  const canvases = getAllCanvases().map((c) => getScaledCanvas(c, scaleMode));
  let totalBytes = 0;

  if (canvases.length === 1) {
    const blob = await canvasToBlob(canvases[0], mime, quality);
    totalBytes = blob.size;
    const url = URL.createObjectURL(blob);
    const filename =
      customFilename ||
      formatFilename(
        settings?.filenameTemplate,
        { ...meta, width: canvases[0].width, height: canvases[0].height },
        ext,
      );
    await triggerDownloadUrl(url, filename);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    showToast(`Saved ${filename} (${formatBytes(totalBytes)})`);
  } else {
    // Export every stacked slice cleanly so zero pixels are ever lost on ultra-tall pages!
    const rawBase =
      customFilename ||
      formatFilename(
        settings?.filenameTemplate,
        { ...meta, width: mainCanvas.width, height: totalFullHeight || mainCanvas.height },
        ext,
      );
    const baseName = rawBase.replace(new RegExp(`\\.${ext}$`, 'i'), '');
    for (let i = 0; i < canvases.length; i += 1) {
      const blob = await canvasToBlob(canvases[i], mime, quality);
      totalBytes += blob.size;
      const url = URL.createObjectURL(blob);
      const partName = `${baseName}-part-${i + 1}-of-${canvases.length}.${ext}`;
      await triggerDownloadUrl(url, partName);
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    showToast(`Saved ${canvases.length} ${ext.toUpperCase()} parts (${formatBytes(totalBytes)})`);
  }
}

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Exports a valid SVG 1.1 document embedding lossless 1:1 PNG image data (full height, all slices).
 * Opens cleanly in Figma, Illustrator, browsers, GitHub READMEs, and Notion.
 */
async function exportSvg(scaleMode = 'original', customFilename = '') {
  const canvases = getAllCanvases().map((c) => getScaledCanvas(c, scaleMode));
  const w = canvases[0].width;
  const fullH = canvases.reduce((sum, c) => sum + c.height, 0);
  let y = 0;
  const images = [];
  for (const c of canvases) {
    const dataUrl = c.toDataURL('image/png');
    images.push(
      `  <image x="0" y="${y}" width="${c.width}" height="${c.height}" href="${dataUrl}" />`,
    );
    y += c.height;
  }
  const title = escapeXml(meta?.title || 'ClickSite Capture');
  const svg = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${fullH}" width="${w}" height="${fullH}">`,
    `  <title>${title}</title>`,
    ...images,
    '</svg>',
    '',
  ].join('\n');

  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const filename =
    customFilename ||
    formatFilename(settings?.filenameTemplate, { ...meta, width: w, height: fullH }, 'svg');
  await triggerDownloadUrl(url, filename);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  showToast(`Saved ${filename} (${formatBytes(blob.size)})`);
}

/**
 * Exports a self-contained single-file offline HTML snapshot containing all lossless PNG slices.
 */
async function exportStandaloneHtml(scaleMode = 'original', customFilename = '') {
  const canvases = getAllCanvases().map((c) => getScaledCanvas(c, scaleMode));
  const w = canvases[0].width;
  const fullH = canvases.reduce((sum, c) => sum + c.height, 0);
  const title = escapeXml(meta?.title || 'ClickSite Capture');
  const imgs = canvases
    .map((c) => `<img src="${c.toDataURL('image/png')}" alt="${title}" width="${c.width}" height="${c.height}" />`)
    .join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<style>
  body { margin: 0; background: #f4f4f4; display: flex; flex-direction: column; align-items: center; padding: 24px; }
  .sheet { background: #fff; box-shadow: 0 12px 36px rgba(0,0,0,.14); max-width: 100%; }
  img { display: block; max-width: 100%; height: auto; }
</style>
</head>
<body>
  <div class="sheet">
${imgs}
  </div>
</body>
</html>
`;
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const filename =
    customFilename ||
    formatFilename(settings?.filenameTemplate, { ...meta, width: w, height: fullH }, 'html');
  await triggerDownloadUrl(url, filename);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  showToast(`Saved ${filename} (${formatBytes(blob.size)})`);
}

async function copyDataUrl() {
  try {
    const dataUrl = mainCanvas.toDataURL('image/png');
    await navigator.clipboard.writeText(dataUrl);
    showToast(`Copied Base64 PNG Data URL (${formatBytes(dataUrl.length)})`);
  } catch (err) {
    showToast(`Copy failed: ${err?.message || 'Permission denied'}`);
  }
}

async function copyPngToClipboard() {
  try {
    const blob = await canvasToBlob(mainCanvas, 'image/png');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    showToast('Copied PNG to clipboard!');
  } catch (err) {
    showToast(`Copy failed: ${err?.message || 'Permission denied'}`);
  }
}

async function exportPdf(pdfOpts) {
  if (!wasm) {
    showToast('Rust/WASM PDF engine not available');
    return;
  }
  const t0 = performance.now();
  const { widthPt, heightPt, marginPt, autoFitPage } = getPdfPageMetrics({
    pdfPaperSize: pdfOpts.paperSize,
    pdfOrientation: pdfOpts.orientation,
    pdfMargin: pdfOpts.margin,
  });

  const footerText = pdfOpts.includeFooter
    ? `${extractDomain(meta?.url || '')}  ·  ${new Date(meta?.createdAt || Date.now()).toLocaleDateString()}`
    : '';

  const canvases = getAllCanvases().map((c) => getScaledCanvas(c, pdfOpts.scaleMode || 'original'));
  const fullH = canvases.reduce((sum, c) => sum + c.height, 0);
  const sliceCanvas = document.createElement('canvas');
  const sliceCtx = sliceCanvas.getContext('2d');
  sliceCtx.imageSmoothingEnabled = false;
  const pages = [];
  const pdfJpegQ = Math.min(
    1.0,
    Math.max(0.6, (pdfOpts.quality ?? settings?.jpegQuality ?? 98) / 100),
  );

  for (const srcCanvas of canvases) {
    const pageSlices = [];
    if (autoFitPage) {
      const maxSliceH = 10000;
      for (let y = 0; y < srcCanvas.height; y += maxSliceH) {
        pageSlices.push({ y, h: Math.min(maxSliceH, srcCanvas.height - y) });
      }
    } else {
      const availW = Math.max(72, widthPt - marginPt * 2);
      const availH = Math.max(72, heightPt - marginPt * 2 - (footerText ? 18 : 0));
      const sliceRatio = availH / availW;
      const sliceH = Math.max(200, Math.round(srcCanvas.width * sliceRatio));
      for (let y = 0; y < srcCanvas.height; y += sliceH) {
        pageSlices.push({ y, h: Math.min(sliceH, srcCanvas.height - y) });
      }
    }

    for (const s of pageSlices) {
      sliceCanvas.width = srcCanvas.width;
      sliceCanvas.height = s.h;
      sliceCtx.fillStyle = '#ffffff';
      sliceCtx.fillRect(0, 0, sliceCanvas.width, s.h);
      sliceCtx.drawImage(srcCanvas, 0, s.y, srcCanvas.width, s.h, 0, 0, srcCanvas.width, s.h);
      const jpegBlob = await canvasToBlob(sliceCanvas, 'image/jpeg', pdfJpegQ);
      const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
      pages.push({
        jpegBytes,
        width: sliceCanvas.width,
        height: s.h,
        footer: footerText,
      });
    }
  }

  const pdfBytes = wasm.buildPdf({
    pages,
    widthPt,
    heightPt,
    marginPt,
    title: meta?.title || 'ClickSite Capture',
    autoFitPage,
  });

  const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(pdfBlob);
  const filename =
    pdfOpts.filename ||
    formatFilename(settings?.filenameTemplate, { ...meta, width: canvases[0].width, height: fullH }, 'pdf');
  await triggerDownloadUrl(url, filename);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  showToast(`Exported ${pages.length}-page PDF (${formatBytes(pdfBlob.size)}) in ${(performance.now() - t0).toFixed(0)}ms`);
}

// =========================================================================
// Wire UI Events
// =========================================================================

document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTool(btn.dataset.tool));
});
document.getElementById('btn-autotrim').addEventListener('click', runAutoTrim);
document.getElementById('btn-crop-apply').addEventListener('click', () => applyCropRect(cropRect));
document.getElementById('btn-crop-cancel').addEventListener('click', () => {
  cropRect = null;
  cropBar.classList.add('hidden');
  clearOverlay();
});

document.querySelectorAll('.swatch').forEach((sw) => {
  sw.addEventListener('click', () => {
    document.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
    sw.classList.add('active');
    activeColor = sw.dataset.color;
  });
});

document.getElementById('strength-range').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  document.getElementById('strength-val').textContent = String(val);
  if (!['blur', 'pixelate', 'spotlight', 'text'].includes(activeTool)) {
    strokeSize = val;
  }
});

document.getElementById('fill-toggle').addEventListener('change', (e) => {
  fillShape = e.target.checked;
});

document.getElementById('btn-undo').addEventListener('click', undo);
document.getElementById('btn-redo').addEventListener('click', redo);
document.getElementById('btn-zoom-in').addEventListener('click', () => setZoom(zoom * 1.25));
document.getElementById('btn-zoom-out').addEventListener('click', () => setZoom(zoom / 1.25));
document.getElementById('btn-zoom-fit').addEventListener('click', fitWidth);
document.getElementById('btn-zoom-100')?.addEventListener('click', () => setZoom(1));
document.getElementById('btn-copy').addEventListener('click', copyPngToClipboard);
document.getElementById('btn-export-png').addEventListener('click', () => exportImage('png'));

// =========================================================================
// Custom Export Studio Modal (live size estimate, scale, quality, filename)
// =========================================================================

const exportModal = document.getElementById('export-modal');
const expFmtGrid = document.getElementById('exp-fmt-grid');
const expScaleRow = document.getElementById('exp-scale-row');
const expQualityField = document.getElementById('exp-quality-field');
const expQuality = document.getElementById('exp-quality');
const expQualityVal = document.getElementById('exp-quality-val');
const expPdfFields = document.getElementById('exp-pdf-fields');
const expFilename = document.getElementById('exp-filename');
const expDims = document.getElementById('exp-dims');
const expSize = document.getElementById('exp-size');
const expDownloadBtn = document.getElementById('exp-download');

let expFmt = 'png';
let expScale = 'original';
let expEstTimer = null;

function syncExportUi() {
  expFmtGrid.querySelectorAll('.fmt-card').forEach((c) => {
    c.classList.toggle('active', c.dataset.fmt === expFmt);
  });
  expScaleRow.querySelectorAll('.scale-pill').forEach((p) => {
    p.classList.toggle('active', p.dataset.scale === expScale);
  });
  const showQuality = ['webp', 'jpg', 'pdf'].includes(expFmt);
  expQualityField.classList.toggle('hidden', !showQuality);
  expPdfFields.classList.toggle('hidden', expFmt !== 'pdf');
  expQualityVal.textContent =
    expFmt === 'webp' && Number(expQuality.value) === 100
      ? 'Lossless'
      : `${expQuality.value}%`;
  expDownloadBtn.textContent = `Download ${expFmt.toUpperCase()}`;

  // Update extension on filename smoothly.
  const current = expFilename.value.trim();
  const base = current
    ? current.replace(/\.(png|svg|webp|jpe?g|pdf|html)$/i, '')
    : formatFilename(settings?.filenameTemplate, meta || {}, expFmt).replace(/\.[^.]+$/, '');
  expFilename.value = `${base}.${expFmt}`;

  // Compute exact output pixel dimensions.
  const sample = getScaledCanvas(mainCanvas, expScale);
  const ratio = sample.width / Math.max(1, mainCanvas.width);
  const outH = Math.round((totalFullHeight || mainCanvas.height) * ratio);
  const tag = expFmt === 'png' || (expFmt === 'webp' && Number(expQuality.value) === 100)
    ? ' · Lossless'
    : expFmt === 'svg'
      ? ' · Lossless SVG'
      : '';
  expDims.textContent = `${sample.width} × ${outH} px${tag}`;

  clearTimeout(expEstTimer);
  expSize.textContent = 'Estimating…';
  expEstTimer = setTimeout(async () => {
    try {
      const sliceCount = getAllCanvases().length;
      const mime =
        expFmt === 'jpg' || expFmt === 'pdf'
          ? 'image/jpeg'
          : expFmt === 'webp'
            ? 'image/webp'
            : 'image/png';
      const q = Number(expQuality.value) / 100;
      const blob = await canvasToBlob(sample, mime, q);
      let est = blob.size * sliceCount;
      if (expFmt === 'svg' || expFmt === 'html') est = Math.round(est * 1.34);
      expSize.textContent = `~${formatBytes(est)}`;
    } catch {
      expSize.textContent = 'Ready';
    }
  }, 120);
}

function openExportModal() {
  expFmt = 'png';
  expScale = 'original';
  expQuality.value = String(settings?.jpegQuality || 98);
  document.getElementById('exp-pdf-paper').value = settings?.pdfPaperSize || 'a4';
  document.getElementById('exp-pdf-orient').value = settings?.pdfOrientation || 'portrait';
  document.getElementById('exp-pdf-margin').value = settings?.pdfMargin || 'compact';
  document.getElementById('exp-pdf-footer').checked = settings?.pdfIncludeFooter !== false;
  expFilename.value = formatFilename(settings?.filenameTemplate, meta || {}, expFmt);
  syncExportUi();
  exportModal.classList.remove('hidden');
}

document.getElementById('btn-open-export').addEventListener('click', openExportModal);
document.getElementById('exp-close').addEventListener('click', () => exportModal.classList.add('hidden'));
exportModal.addEventListener('click', (e) => {
  if (e.target === exportModal) exportModal.classList.add('hidden');
});
expFmtGrid.addEventListener('click', (e) => {
  const card = e.target.closest('.fmt-card');
  if (!card) return;
  expFmt = card.dataset.fmt;
  syncExportUi();
});
expScaleRow.addEventListener('click', (e) => {
  const pill = e.target.closest('.scale-pill');
  if (!pill) return;
  expScale = pill.dataset.scale;
  syncExportUi();
});
expQuality.addEventListener('input', syncExportUi);
document.getElementById('exp-copy-img').addEventListener('click', copyPngToClipboard);
document.getElementById('exp-copy-url').addEventListener('click', copyDataUrl);

expDownloadBtn.addEventListener('click', async () => {
  const filename = expFilename.value.trim();
  const q = Number(expQuality.value) / 100;
  exportModal.classList.add('hidden');
  if (expFmt === 'png') await exportImage('png', 1.0, expScale, filename);
  else if (expFmt === 'webp') await exportImage('webp', q, expScale, filename);
  else if (expFmt === 'jpg') await exportImage('jpg', q, expScale, filename);
  else if (expFmt === 'svg') await exportSvg(expScale, filename);
  else if (expFmt === 'html') await exportStandaloneHtml(expScale, filename);
  else if (expFmt === 'pdf') {
    await exportPdf({
      paperSize: document.getElementById('exp-pdf-paper').value,
      orientation: document.getElementById('exp-pdf-orient').value,
      margin: document.getElementById('exp-pdf-margin').value,
      includeFooter: document.getElementById('exp-pdf-footer').checked,
      quality: Number(expQuality.value),
      scaleMode: expScale,
      filename,
    });
  }
});

const toolRail = document.getElementById('tool-rail');
const editControls = document.getElementById('edit-controls');
const btnToggleEdit = document.getElementById('btn-toggle-edit');
let editMode = false;

function setEditMode(enabled) {
  editMode = Boolean(enabled);
  toolRail.classList.toggle('hidden', !editMode);
  editControls.classList.toggle('hidden', !editMode);
  btnToggleEdit.classList.toggle('active', editMode);
  btnToggleEdit.textContent = editMode ? 'Done' : 'Edit';
  if (!editMode) {
    setActiveTool('select');
  }
  fitWidth();
}

btnToggleEdit.addEventListener('click', () => setEditMode(!editMode));
document.getElementById('btn-top-options').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_PAGE', page: 'options' });
});
document.getElementById('btn-delete-top').addEventListener('click', async () => {
  if (!meta?.id) return;
  if (!confirm('Delete this capture from local history?')) return;
  await deleteCapture(meta.id);
  showToast('Deleted capture');
  setTimeout(() => window.close(), 400);
});

document.getElementById('btn-toggle-info').addEventListener('click', () => {
  inspector.classList.toggle('hidden');
});
document.getElementById('btn-open-history').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_PAGE', page: 'history' });
});
document.getElementById('insp-options').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_PAGE', page: 'options' });
});
document.getElementById('insp-reset').addEventListener('click', () => {
  stepCounter = 1;
  showToast('Step counter reset to 1');
});
document.getElementById('insp-delete').addEventListener('click', async () => {
  if (!meta?.id) return;
  if (!confirm('Delete this capture from local history?')) return;
  await deleteCapture(meta.id);
  showToast('Deleted capture');
  setTimeout(() => window.close(), 500);
});

titleInput.addEventListener('change', async () => {
  const name = titleInput.value.trim() || 'ClickSite Capture';
  titleInput.value = name;
  document.title = `${name} — ClickSite`;
  if (meta) {
    meta.title = name;
    await updateCaptureMeta(meta.id, { title: name });
    showToast('Renamed capture');
  }
});

// Keep pdfModal var harmlessly bound & close exportModal on Escape
const pdfModal = document.getElementById('pdf-modal');

// Keyboard shortcuts (editing + quick tool switching)
const TOOL_SHORTCUTS = {
  v: 'select',
  c: 'crop',
  r: 'rect',
  o: 'ellipse',
  a: 'arrow',
  l: 'line',
  p: 'pen',
  h: 'highlight',
  t: 'text',
  n: 'step',
  b: 'blur',
  x: 'pixelate',
  s: 'spotlight',
};

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z' && !e.shiftKey) {
    e.preventDefault();
    undo();
  } else if (mod && ((key === 'z' && e.shiftKey) || key === 'y')) {
    e.preventDefault();
    redo();
  } else if (mod && key === 'c' && !window.getSelection()?.toString()) {
    e.preventDefault();
    copyPngToClipboard();
  } else if (mod && (e.key === '=' || e.key === '+')) {
    e.preventDefault();
    setZoom(zoom * 1.2);
  } else if (mod && e.key === '-') {
    e.preventDefault();
    setZoom(zoom / 1.2);
  } else if (mod && e.key === '0') {
    e.preventDefault();
    fitWidth();
  } else if (e.key === 'Escape') {
    setActiveTool('select');
    exportModal.classList.add('hidden');
  } else if (!mod && !e.altKey && TOOL_SHORTCUTS[key]) {
    if (!editMode && TOOL_SHORTCUTS[key] !== 'select') setEditMode(true);
    setActiveTool(TOOL_SHORTCUTS[key]);
  }
});

// =========================================================================
// Boot
// =========================================================================

(async () => {
  try {
    settings = await loadSettings();
    applyTheme(settings.theme);

    try {
      wasm = await loadWasmEngine();
    } catch (err) {
      console.warn('WASM load failed, falling back gracefully:', err);
    }

    const params = new URLSearchParams(location.search);
    const sessionId = params.get('session');
    const captureId = params.get('id');

    if (sessionId) {
      const session = await getSession(sessionId);
      if (!session) throw new Error('Capture session expired or was already processed.');
      const stitched = await stitchSession(session);
      await deleteSession(sessionId).catch(() => {});

      meta = {
        id: generateId('cap'),
        title: session.title || extractDomain(session.url),
        url: session.url || '',
        mode: session.mode || 'full',
        scrollType: session.scrollType || 'document',
        width: stitched.width,
        height: stitched.height,
        tileCount: stitched.tileCount,
        durationMs: session.durationMs || 0,
        wasmMs: stitched.wasmMs || 0,
        dpr: session.dpr || 1,
        createdAt: session.createdAt || Date.now(),
        byteSize: 0,
        thumbnail: '',
        hasEdits: false,
      };

      populateInspector();
      fitWidth();
      loader.classList.add('hidden');
      await persistCurrentCapture(true);

      if (settings.autoAction === 'download') {
        if (settings.defaultFormat === 'pdf') {
          await exportPdf({
            paperSize: settings.pdfPaperSize,
            orientation: settings.pdfOrientation,
            margin: settings.pdfMargin,
            includeFooter: settings.pdfIncludeFooter,
          });
        } else {
          await exportImage(settings.defaultFormat);
        }
      }
      if (session.truncated) {
        showToast('Reached max capture height limit (adjustable in Options).');
      }
    } else if (captureId) {
      loaderTitle.textContent = 'Loading capture…';
      loaderSub.textContent = 'Reading from local IndexedDB';
      const saved = await getCapture(captureId);
      if (!saved || !saved.blobs.length) throw new Error('Saved capture not found.');
      clearExtraSlices();
      let sumH = 0;
      for (let i = 0; i < saved.blobs.length; i += 1) {
        const blobUrl = URL.createObjectURL(saved.blobs[i]);
        const img = await loadImage(blobUrl);
        URL.revokeObjectURL(blobUrl);
        if (i === 0) {
          mainCanvas.width = img.width;
          mainCanvas.height = img.height;
          overlayCanvas.width = img.width;
          overlayCanvas.height = img.height;
          mainCtx.imageSmoothingEnabled = false;
          mainCtx.drawImage(img, 0, 0);
        } else {
          const c = document.createElement('canvas');
          c.width = img.width;
          c.height = img.height;
          c.style.display = 'block';
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, 0, 0);
          stage.appendChild(c);
          extraSlices.push(c);
        }
        sumH += img.height;
      }
      totalFullHeight = sumH;
      meta = saved.meta;
      populateInspector();
      fitWidth();
      loader.classList.add('hidden');
    } else {
      // Friendly fallback when editor.html is opened directly: load latest saved capture, or show quick actions.
      const recent = await listCaptures(1).catch(() => []);
      if (recent.length) {
        location.replace(
          chrome.runtime.getURL(`src/editor/editor.html?id=${encodeURIComponent(recent[0].id)}`),
        );
        return;
      }
      loaderTitle.textContent = 'No captures yet';
      loaderSub.innerHTML =
        'Use the ClickSite toolbar button (or <strong>Alt+Shift+C</strong>) on any website, or use the <a href="../screen/screen.html">Screen Picker</a> for restricted tabs.';
      document.querySelector('.spinner')?.classList.add('hidden');
      return;
    }
  } catch (err) {
    loaderTitle.textContent = 'Could not open capture';
    loaderSub.textContent = err?.message || String(err);
    document.querySelector('.spinner')?.classList.add('hidden');
  }
})();
