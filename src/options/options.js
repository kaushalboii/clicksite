import {
  DEFAULT_SETTINGS,
  applyTheme,
  formatBytes,
  formatFilename,
  loadSettings,
  saveSettings,
} from '../lib/settings.js';
import { clearAllCaptures, getStorageStats } from '../lib/db.js';
import { loadWasmEngine } from '../lib/wasm-engine.js';

const toastEl = document.getElementById('toast');
const savePill = document.getElementById('save-pill');
let settings = null;
let wasm = null;

const FIELD_IDS = [
  'theme',
  'defaultFormat',
  'jpegQuality',
  'autoAction',
  'saveHistory',
  'maxHistoryItems',
  'stickyMode',
  'hideScrollbars',
  'detectInnerScroller',
  'wasmSeamAlign',
  'extraScrollDelayMs',
  'maxCaptureHeightPx',
  'pdfPaperSize',
  'pdfOrientation',
  'pdfMargin',
  'pdfIncludeFooter',
  'filenameTemplate',
  'downloadSubfolder',
];

const TAB_TITLES = {
  general: 'General',
  capture: 'Capture Engine',
  pdf: 'PDF Export',
  files: 'Files & Naming',
  storage: 'Storage & Privacy',
  engine: 'Rust/WASM & About',
};

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.remove('show'), 2100);
}

function populateForm() {
  for (const key of FIELD_IDS) {
    const el = document.getElementById(`opt-${key}`);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(settings[key]);
    else el.value = String(settings[key] ?? DEFAULT_SETTINGS[key]);
  }
  document.getElementById('val-jpegQuality').textContent = `${settings.jpegQuality}%`;
  document.getElementById('val-extraScrollDelayMs').textContent = `${settings.extraScrollDelayMs} ms`;
  updateFilenamePreview();
}

function updateFilenamePreview() {
  const tpl = document.getElementById('opt-filenameTemplate').value || DEFAULT_SETTINGS.filenameTemplate;
  const fmt = document.getElementById('opt-defaultFormat').value || 'png';
  const preview = formatFilename(
    tpl,
    {
      title: 'Documentation Overview',
      url: 'https://example.com/docs/getting-started',
      mode: 'full',
      width: 1440,
      height: 6200,
      createdAt: Date.now(),
    },
    fmt,
  );
  const sub = document.getElementById('opt-downloadSubfolder').value.trim();
  document.getElementById('filename-preview').textContent = sub ? `${sub}/${preview}` : preview;
}

async function persistField(key, value) {
  savePill.textContent = 'Saving…';
  settings = await saveSettings({ [key]: value });
  if (key === 'theme') applyTheme(settings.theme);
  updateFilenamePreview();
  savePill.textContent = 'All changes saved';
}

async function refreshStorage() {
  const stats = await getStorageStats();
  const quotaStr = stats.quota ? ` / ${formatBytes(stats.quota)} quota` : '';
  document.getElementById('storage-summary').textContent =
    `${stats.count} capture${stats.count === 1 ? '' : 's'} stored · ${formatBytes(stats.usage)}${quotaStr}`;
}

// Navigation tabs
document.querySelectorAll('#settings-nav .nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll('#settings-nav .nav-item').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== tab));
    document.getElementById('tab-heading').textContent = TAB_TITLES[tab] || 'Settings';
    if (tab === 'storage') refreshStorage();
  });
});

// Wire form controls
for (const key of FIELD_IDS) {
  const el = document.getElementById(`opt-${key}`);
  if (!el) continue;
  const eventName = el.type === 'range' || el.type === 'text' ? 'input' : 'change';
  el.addEventListener(eventName, () => {
    let val;
    if (el.type === 'checkbox') val = el.checked;
    else if (el.type === 'number' || el.type === 'range') val = Number(el.value);
    else val = el.value;

    if (key === 'jpegQuality') document.getElementById('val-jpegQuality').textContent = `${val}%`;
    if (key === 'extraScrollDelayMs') document.getElementById('val-extraScrollDelayMs').textContent = `${val} ms`;
    persistField(key, val);
  });
}

// Token quick-insert buttons
document.getElementById('token-pills').addEventListener('click', (e) => {
  const btn = e.target.closest('.token-pill');
  if (!btn) return;
  const input = document.getElementById('opt-filenameTemplate');
  const token = btn.dataset.token;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = `${input.value.slice(0, start)}${token}${input.value.slice(end)}`;
  input.focus();
  persistField('filenameTemplate', input.value);
});

// Sidebar action buttons
document.getElementById('btn-open-gallery').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_PAGE', page: 'history' });
});
document.getElementById('btn-shortcuts').addEventListener('click', () => {
  if (chrome.tabs?.create) {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  }
});

// Storage & backup controls
document.getElementById('btn-clear-history').addEventListener('click', async () => {
  if (!confirm('Delete ALL saved captures from local IndexedDB? This cannot be undone.')) return;
  await clearAllCaptures();
  await refreshStorage();
  showToast('Cleared all local captures');
});

document.getElementById('btn-export-settings').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'clicksite-settings.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  showToast('Exported settings JSON');
});

document.getElementById('btn-import-settings').addEventListener('click', () => {
  document.getElementById('import-file').click();
});
document.getElementById('import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    settings = await saveSettings(parsed);
    populateForm();
    applyTheme(settings.theme);
    showToast('Imported settings successfully');
  } catch {
    showToast('Invalid JSON settings file');
  }
  e.target.value = '';
});

document.getElementById('btn-reset-settings').addEventListener('click', async () => {
  if (!confirm('Reset all ClickSite options to their default values?')) return;
  settings = await saveSettings(DEFAULT_SETTINGS);
  populateForm();
  applyTheme(settings.theme);
  showToast('Restored default settings');
});

// Rust/WASM live benchmark
document.getElementById('btn-run-bench').addEventListener('click', async () => {
  const btn = document.getElementById('btn-run-bench');
  btn.disabled = true;
  try {
    if (!wasm) wasm = await loadWasmEngine();
    const res = wasm.runBenchmark();
    document.getElementById('bench-status').textContent = 'Ready';
    document.getElementById('bench-status').style.color = 'var(--success)';
    document.getElementById('bench-overlap').textContent = `${res.overlapMs} ms`;
    document.getElementById('bench-trim').textContent = `${res.trimMs} ms`;
    document.getElementById('bench-blur').textContent = `${res.blurMs} ms`;
    document.getElementById('bench-note').textContent =
      `Completed ${res.resolution} benchmark in ${res.totalMs} ms total (detected exact overlap: ${res.overlapFound}px).`;
    showToast(`WASM benchmark finished in ${res.totalMs} ms`);
  } catch (err) {
    document.getElementById('bench-status').textContent = 'Error';
    document.getElementById('bench-status').style.color = 'var(--danger)';
    document.getElementById('bench-note').textContent = err?.message || String(err);
  } finally {
    btn.disabled = false;
  }
});

(async () => {
  settings = await loadSettings();
  applyTheme(settings.theme);
  populateForm();
  await refreshStorage();
  try {
    wasm = await loadWasmEngine();
    document.getElementById('bench-status').textContent = `v${(wasm.version / 10000).toFixed(1)}`;
    document.getElementById('bench-status').style.color = 'var(--success)';
  } catch {
    document.getElementById('bench-status').textContent = 'Offline';
  }
})();
