import { applyTheme, extractDomain, formatBytes, formatFilename, loadSettings, saveSettings } from '../lib/settings.js';
import { clearAllCaptures, deleteCapture, getCapture, listCaptures } from '../lib/db.js';

const grid = document.getElementById('grid');
const empty = document.getElementById('empty');
const countBadge = document.getElementById('count-badge');
const searchInput = document.getElementById('search-input');
const filterPills = document.getElementById('filter-pills');
const toastEl = document.getElementById('toast');

let allItems = [];
let settings = null;
let activeMode = 'all';

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.remove('show'), 2100);
}

function openEditor(id) {
  const url = chrome.runtime.getURL(`src/editor/editor.html?id=${encodeURIComponent(id)}`);
  chrome.tabs.create({ url });
}

async function downloadItem(id) {
  const saved = await getCapture(id);
  if (!saved?.blobs?.length) {
    showToast('Capture image missing');
    return;
  }
  const url = URL.createObjectURL(saved.blobs[0]);
  const filename = formatFilename(settings.filenameTemplate, saved.meta, 'png');
  const res = await chrome.runtime
    .sendMessage({
      type: 'DOWNLOAD_URL',
      url,
      filename,
      subfolder: settings.downloadSubfolder || '',
    })
    .catch(() => null);
  if (!res?.ok) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 8000);
  showToast(`Downloaded ${filename}`);
}

async function copyItem(id) {
  const saved = await getCapture(id);
  if (!saved?.blobs?.length) {
    showToast('Capture image missing');
    return;
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': saved.blobs[0] })]);
    showToast('Copied PNG to clipboard!');
  } catch (err) {
    showToast(`Copy failed: ${err?.message || 'Permission denied'}`);
  }
}

function formatModeLabel(mode) {
  if (mode === 'region') return 'Region';
  if (mode === 'visible') return 'Visible';
  if (mode === 'screen') return 'Screen';
  return 'Full Page';
}

function render() {
  const q = searchInput.value.trim().toLowerCase();
  const mode = activeMode;
  const filtered = allItems.filter((item) => {
    if (mode !== 'all' && item.mode !== mode) return false;
    if (!q) return true;
    const hay = `${item.title || ''} ${item.url || ''}`.toLowerCase();
    return hay.includes(q);
  });

  countBadge.textContent = String(filtered.length);
  grid.innerHTML = '';
  empty.classList.toggle('hidden', filtered.length > 0);
  grid.classList.toggle('hidden', filtered.length === 0);

  for (const item of filtered) {
    const card = document.createElement('article');
    card.className = 'cap-card';

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'thumb-wrap';
    const img = document.createElement('img');
    img.src = item.thumbnail || '';
    img.alt = item.title || 'Capture';
    thumbWrap.append(img);
    thumbWrap.addEventListener('click', () => openEditor(item.id));

    const body = document.createElement('div');
    body.className = 'cap-body';
    const titleRow = document.createElement('div');
    titleRow.style.display = 'flex';
    titleRow.style.alignItems = 'center';
    titleRow.style.justifyContent = 'space-between';
    titleRow.style.gap = '6px';

    const title = document.createElement('div');
    title.className = 'cap-title';
    title.textContent = item.title || extractDomain(item.url);
    title.addEventListener('click', () => openEditor(item.id));

    const modeBadge = document.createElement('span');
    modeBadge.className = 'badge badge-muted';
    modeBadge.style.fontSize = '10px';
    modeBadge.textContent = formatModeLabel(item.mode);
    titleRow.append(title, modeBadge);

    const metaRow = document.createElement('div');
    metaRow.className = 'cap-meta tabular';
    const left = document.createElement('span');
    left.textContent = `${extractDomain(item.url)} · ${item.width}×${item.height}`;
    const right = document.createElement('span');
    right.textContent = formatBytes(item.byteSize || 0);
    metaRow.append(left, right);

    body.append(titleRow, metaRow);

    const actions = document.createElement('div');
    actions.className = 'cap-actions';
    const openBtn = document.createElement('button');
    openBtn.className = 'btn btn-primary btn-sm';
    openBtn.textContent = 'Edit';
    openBtn.addEventListener('click', () => openEditor(item.id));

    const rightBtns = document.createElement('div');
    rightBtns.style.display = 'flex';
    rightBtns.style.gap = '4px';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn btn-secondary btn-sm';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', () => copyItem(item.id));

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn btn-secondary btn-sm';
    dlBtn.textContent = 'PNG';
    dlBtn.addEventListener('click', () => downloadItem(item.id));

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-ghost btn-sm';
    delBtn.textContent = '×';
    delBtn.title = 'Delete capture';
    delBtn.style.color = 'var(--danger)';
    delBtn.style.padding = '0 8px';
    delBtn.addEventListener('click', async () => {
      if (!confirm(`Delete "${item.title || 'capture'}"?`)) return;
      await deleteCapture(item.id);
      allItems = allItems.filter((x) => x.id !== item.id);
      render();
      showToast('Deleted capture');
    });

    rightBtns.append(copyBtn, dlBtn, delBtn);
    actions.append(openBtn, rightBtns);
    card.append(thumbWrap, body, actions);
    grid.append(card);
  }
}

searchInput.addEventListener('input', render);
filterPills.addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-pill');
  if (!btn) return;
  activeMode = btn.dataset.mode || 'all';
  filterPills.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('active', p === btn));
  render();
});
document.getElementById('btn-theme').addEventListener('click', async () => {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const next = cur === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  settings = await saveSettings({ theme: next });
});
document.getElementById('btn-options').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_PAGE', page: 'options' });
});
document.getElementById('btn-clear').addEventListener('click', async () => {
  if (!allItems.length) return;
  if (!confirm('Delete ALL captures from local history?')) return;
  await clearAllCaptures();
  allItems = [];
  render();
  showToast('Cleared gallery');
});

(async () => {
  settings = await loadSettings();
  applyTheme(settings.theme);
  allItems = await listCaptures(200);
  render();
})();
