export const DEFAULT_SETTINGS = Object.freeze({
  // General
  theme: 'light', // 'light' | 'dark' | 'system'
  defaultFormat: 'png', // 'png' | 'jpg' | 'pdf'
  jpegQuality: 100, // 60..100 (default max crisp quality)
  autoAction: 'editor', // 'editor' | 'download'
  saveHistory: true,
  maxHistoryItems: 40,

  // Capture
  extraScrollDelayMs: 80, // 0..600 ms settle delay after Chrome rate limit
  stickyMode: 'smart', // 'smart' | 'hide' | 'keep'
  hideScrollbars: true,
  detectInnerScroller: true,
  wasmSeamAlign: true,
  maxCaptureHeightPx: 60000, // CSS pixels safety cap (prevents missing tall pages)

  // PDF Export
  pdfPaperSize: 'a4', // 'auto' | 'a4' | 'letter' | 'legal' | 'tabloid'
  pdfOrientation: 'portrait', // 'portrait' | 'landscape'
  pdfMargin: 'compact', // 'none' | 'compact' | 'standard' | 'wide'
  pdfIncludeFooter: true,

  // File Naming
  filenameTemplate: '{domain}-{date}-{time}',
  downloadSubfolder: 'ClickSite',
});

export const PAPER_SIZES_PT = Object.freeze({
  a4: { label: 'A4 (210 × 297 mm)', w: 595.28, h: 841.89 },
  letter: { label: 'US Letter (8.5 × 11 in)', w: 612.0, h: 792.0 },
  legal: { label: 'US Legal (8.5 × 14 in)', w: 612.0, h: 1008.0 },
  tabloid: { label: 'Tabloid (11 × 17 in)', w: 792.0, h: 1224.0 },
  auto: { label: 'Auto-fit to capture', w: 612.0, h: 0 },
});

export const PDF_MARGINS_PT = Object.freeze({
  none: 0,
  compact: 18,
  standard: 36,
  wide: 54,
});

const STORAGE_KEY = 'clicksite_settings_v1';

export function sanitizeSettings(raw = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!['system', 'light', 'dark'].includes(merged.theme)) merged.theme = 'system';
  if (!['png', 'jpg', 'pdf'].includes(merged.defaultFormat)) merged.defaultFormat = 'png';
  if (!['editor', 'download'].includes(merged.autoAction)) merged.autoAction = 'editor';
  if (!['smart', 'hide', 'keep'].includes(merged.stickyMode)) merged.stickyMode = 'smart';
  if (!['auto', 'a4', 'letter', 'legal', 'tabloid'].includes(merged.pdfPaperSize)) {
    merged.pdfPaperSize = 'a4';
  }
  if (!['portrait', 'landscape'].includes(merged.pdfOrientation)) {
    merged.pdfOrientation = 'portrait';
  }
  if (!['none', 'compact', 'standard', 'wide'].includes(merged.pdfMargin)) {
    merged.pdfMargin = 'compact';
  }

  merged.jpegQuality = clampInt(merged.jpegQuality, 60, 100, DEFAULT_SETTINGS.jpegQuality);
  merged.extraScrollDelayMs = clampInt(
    merged.extraScrollDelayMs,
    0,
    1000,
    DEFAULT_SETTINGS.extraScrollDelayMs,
  );
  merged.maxHistoryItems = clampInt(merged.maxHistoryItems, 5, 200, DEFAULT_SETTINGS.maxHistoryItems);
  merged.maxCaptureHeightPx = clampInt(
    merged.maxCaptureHeightPx,
    4000,
    120000,
    DEFAULT_SETTINGS.maxCaptureHeightPx,
  );
  merged.saveHistory = Boolean(merged.saveHistory);
  merged.hideScrollbars = Boolean(merged.hideScrollbars);
  merged.detectInnerScroller = Boolean(merged.detectInnerScroller);
  merged.wasmSeamAlign = Boolean(merged.wasmSeamAlign);
  merged.pdfIncludeFooter = Boolean(merged.pdfIncludeFooter);
  merged.filenameTemplate =
    typeof merged.filenameTemplate === 'string' && merged.filenameTemplate.trim()
      ? merged.filenameTemplate.trim().slice(0, 120)
      : DEFAULT_SETTINGS.filenameTemplate;
  merged.downloadSubfolder =
    typeof merged.downloadSubfolder === 'string'
      ? sanitizePathSegment(merged.downloadSubfolder.trim()).slice(0, 60)
      : '';
  return merged;
}

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizePathSegment(input) {
  return String(input || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function extractDomain(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname.replace(/^www\./, '') || 'page';
  } catch {
    return 'page';
  }
}

export function formatFilename(template, meta = {}, ext = 'png') {
  const d = meta.createdAt ? new Date(meta.createdAt) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const domain = sanitizePathSegment(extractDomain(meta.url || '')) || 'page';
  const title = sanitizePathSegment(meta.title || 'capture').slice(0, 60) || 'capture';

  const tokens = {
    title,
    domain,
    date,
    time,
    timestamp: String(d.getTime()),
    mode: sanitizePathSegment(meta.mode || 'full'),
    width: String(meta.width || 0),
    height: String(meta.height || 0),
  };

  let base = String(template || DEFAULT_SETTINGS.filenameTemplate).replace(
    /\{(title|domain|date|time|timestamp|mode|width|height)\}/g,
    (_, key) => tokens[key] ?? '',
  );
  base = sanitizePathSegment(base) || `clicksite-${date}-${time}`;
  const cleanExt = String(ext || 'png').replace(/^\./, '').toLowerCase();
  return `${base}.${cleanExt}`;
}

export function getPdfPageMetrics(settings) {
  const spec = PAPER_SIZES_PT[settings.pdfPaperSize] || PAPER_SIZES_PT.a4;
  const marginPt = PDF_MARGINS_PT[settings.pdfMargin] ?? PDF_MARGINS_PT.compact;
  if (settings.pdfPaperSize === 'auto') {
    const w = settings.pdfOrientation === 'landscape' ? 841.89 : 612.0;
    return { widthPt: w, heightPt: 0, marginPt, autoFitPage: true };
  }
  const isLandscape = settings.pdfOrientation === 'landscape';
  return {
    widthPt: isLandscape ? spec.h : spec.w,
    heightPt: isLandscape ? spec.w : spec.h,
    marginPt,
    autoFitPage: false,
  };
}

export async function loadSettings() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return { ...DEFAULT_SETTINGS };
  }
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return sanitizeSettings(result[STORAGE_KEY]);
}

export async function saveSettings(partial) {
  const current = await loadSettings();
  const next = sanitizeSettings({ ...current, ...partial });
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  }
  return next;
}

export function applyTheme(theme = 'system') {
  const root = document.documentElement;
  if (theme === 'dark' || theme === 'light') {
    root.dataset.theme = theme;
  } else {
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = prefersDark ? 'dark' : 'light';
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val < 10 && i > 0 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
}
