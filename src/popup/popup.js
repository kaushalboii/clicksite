import { applyTheme, extractDomain, loadSettings, saveSettings } from '../lib/settings.js';
import { listCaptures } from '../lib/db.js';

const actionsCard = document.getElementById('actions-card');
const progressCard = document.getElementById('progress-card');
const progressMsg = document.getElementById('progress-message');
const progressPct = document.getElementById('progress-pct');
const progressFill = document.getElementById('progress-fill');
const progressSteps = document.getElementById('progress-steps');
const errorBox = document.getElementById('error-box');
const recentSection = document.getElementById('recent-section');
const recentList = document.getElementById('recent-list');
const captureBtn = document.getElementById('btn-capture');
const captureLabel = document.getElementById('capture-label');
const siteLine = document.getElementById('site-line');
const subActions = document.getElementById('sub-actions');

let activeTabUrl = '';
let isRestrictedTab = false;

function isNewTabUrl(url = '') {
  return (
    url === 'chrome://newtab/' ||
    url === 'chrome://newtab' ||
    url.startsWith('chrome://newtab?') ||
    url === 'edge://newtab/' ||
    url === 'edge://newtab' ||
    url === 'about:newtab'
  );
}

function isRestricted(url = '') {
  // Chrome hides tab.url (returns '') on restricted internal pages like chrome://extensions.
  if (!url) return true;
  if (isNewTabUrl(url)) return false;
  const blocked = [
    'chrome://',
    'chrome-extension://',
    'extension://',
    'edge://',
    'about:',
    'devtools://',
    'view-source:',
    'chrome-search://',
    'https://chrome.google.com/webstore',
    'https://chromewebstore.google.com',
    'https://microsoftedge.microsoft.com/addons',
  ];
  return blocked.some((p) => url.startsWith(p));
}

function renderState(st) {
  if (!st) return;
  const active = ['preparing', 'capturing', 'stitching', 'selecting'].includes(st.status);
  actionsCard.classList.toggle('hidden', active);
  progressCard.classList.toggle('hidden', !active);

  if (st.status === 'error' && st.error) {
    // Only show errors that actually belong to the active normal tab (never stale/empty warnings).
    const matchesTab = Boolean(activeTabUrl && st.url && st.url === activeTabUrl && !isRestrictedTab);
    errorBox.textContent = st.error;
    errorBox.classList.toggle('hidden', !matchesTab);
  } else {
    errorBox.classList.add('hidden');
  }

  if (active) {
    const pct = Math.max(0, Math.min(100, Math.round(st.progress || 0)));
    progressMsg.textContent = st.message || 'Capturing…';
    progressPct.textContent = `${pct}%`;
    progressFill.style.width = `${Math.max(8, pct)}%`;
    progressSteps.textContent =
      st.status === 'selecting'
        ? 'Press Esc to cancel'
        : st.totalSteps > 0
          ? `${st.step} of ${st.totalSteps}`
          : 'Reading page…';
  }
}

async function triggerCapture(mode) {
  errorBox.classList.add('hidden');
  const res = await chrome.runtime.sendMessage({ type: 'START_CAPTURE', mode });
  if (res && !res.ok && res.error) {
    errorBox.textContent = res.error;
    errorBox.classList.remove('hidden');
    return;
  }
  if (mode === 'region') window.close();
}

function openPage(page) {
  chrome.runtime.sendMessage({ type: 'OPEN_PAGE', page });
  window.close();
}

function formatAgo(ts) {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

async function renderActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabUrl = tab?.url || '';
    isRestrictedTab = isRestricted(activeTabUrl);

    if (isRestrictedTab) {
      captureLabel.textContent = 'Capture';
      siteLine.textContent = 'Lossless 1:1 PNG';
      subActions.classList.add('hidden');
      errorBox.classList.add('hidden');
    } else if (isNewTabUrl(activeTabUrl)) {
      captureLabel.textContent = 'Capture';
      siteLine.textContent = 'New Tab · Lossless 1:1 PNG';
      subActions.classList.add('hidden');
    } else {
      captureLabel.textContent = 'Capture';
      siteLine.textContent = `${extractDomain(activeTabUrl)} · Full page PNG`;
      subActions.classList.remove('hidden');
    }
  } catch {
    captureLabel.textContent = 'Capture';
    siteLine.textContent = 'Full page · Lossless PNG';
  }
}

async function renderRecent() {
  try {
    const items = await listCaptures(2);
    if (!items.length) {
      recentSection.classList.add('hidden');
      return;
    }
    recentSection.classList.remove('hidden');
    recentList.innerHTML = '';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.className = 'recent-item';
      const img = document.createElement('img');
      img.className = 'recent-thumb';
      img.src = item.thumbnail || '';
      img.alt = '';
      const info = document.createElement('div');
      info.className = 'recent-info';
      const title = document.createElement('div');
      title.className = 'recent-title';
      title.textContent = item.title || extractDomain(item.url);
      const sub = document.createElement('div');
      sub.className = 'recent-sub';
      sub.textContent = `${item.width}×${item.height} · ${formatAgo(item.createdAt)}`;
      info.append(title, sub);
      btn.append(img, info);
      btn.addEventListener('click', () => {
        const url = chrome.runtime.getURL(`src/editor/editor.html?id=${encodeURIComponent(item.id)}`);
        chrome.tabs.create({ url });
        window.close();
      });
      recentList.append(btn);
    }
  } catch {
    recentSection.classList.add('hidden');
  }
}

// One smart Capture button: always attempts direct capture first (instant 1-click!),
// and automatically falls back to Chrome's native Screen Picker only if Chrome hard-blocks the tab.
captureBtn.addEventListener('click', () => {
  triggerCapture('full');
});
document.getElementById('btn-visible').addEventListener('click', () => triggerCapture('visible'));
document.getElementById('btn-region').addEventListener('click', () => triggerCapture('region'));
document.getElementById('btn-cancel').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'CANCEL_CAPTURE' });
});
document.getElementById('btn-theme').addEventListener('click', async () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  await saveSettings({ theme: next });
});
document.getElementById('btn-options').addEventListener('click', () => openPage('options'));
document.getElementById('btn-history').addEventListener('click', () => openPage('history'));
document.getElementById('btn-see-all').addEventListener('click', () => openPage('history'));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'CAPTURE_STATE') renderState(msg.state);
});

(async () => {
  const settings = await loadSettings();
  applyTheme(settings.theme);
  await renderActiveTab();
  const res = await chrome.runtime.sendMessage({ type: 'GET_CAPTURE_STATE' }).catch(() => null);
  if (res?.state) renderState(res.state);
  await renderRecent();
})();
