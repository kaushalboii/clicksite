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

function renderState(st) {
  if (!st) return;
  const active = ['preparing', 'capturing', 'stitching', 'selecting'].includes(st.status);
  actionsCard.classList.toggle('hidden', active);
  progressCard.classList.toggle('hidden', !active);

  if (st.status === 'error' && st.error) {
    // Only display error if it matches the currently viewed tab (avoid stale errors across tabs).
    const showErr = !st.url || !activeTabUrl || st.url === activeTabUrl;
    errorBox.textContent = st.error;
    errorBox.classList.toggle('hidden', !showErr);
  } else {
    errorBox.classList.add('hidden');
  }

  if (active) {
    const pct = Math.max(0, Math.min(100, Math.round(st.progress || 0)));
    progressMsg.textContent = st.message || 'Working…';
    progressPct.textContent = `${pct}%`;
    progressFill.style.width = `${Math.max(6, pct)}%`;
    if (st.status === 'selecting') {
      progressSteps.textContent = 'Press Esc on page to cancel';
    } else if (st.totalSteps > 0) {
      progressSteps.textContent = `Section ${st.step} / ${st.totalSteps}`;
    } else {
      progressSteps.textContent = 'Scanning page height…';
    }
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
  if (mode === 'region') {
    window.close();
  }
}

function openPage(page) {
  chrome.runtime.sendMessage({ type: 'OPEN_PAGE', page });
  window.close();
}

function formatAgo(ts) {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

async function renderRecent() {
  try {
    const items = await listCaptures(3);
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
      sub.className = 'recent-sub tabular';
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

document.getElementById('btn-full').addEventListener('click', () => triggerCapture('full'));
document.getElementById('btn-visible').addEventListener('click', () => triggerCapture('visible'));
document.getElementById('btn-region').addEventListener('click', () => triggerCapture('region'));
document.getElementById('btn-screen').addEventListener('click', () => openPage('screen'));
document.getElementById('btn-theme').addEventListener('click', async () => {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const next = cur === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  await saveSettings({ theme: next });
});
document.getElementById('btn-cancel').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'CANCEL_CAPTURE' });
});
document.getElementById('btn-options').addEventListener('click', () => openPage('options'));
document.getElementById('footer-options').addEventListener('click', () => openPage('options'));
document.getElementById('btn-history').addEventListener('click', () => openPage('history'));
document.getElementById('footer-history').addEventListener('click', () => openPage('history'));
document.getElementById('btn-see-all').addEventListener('click', () => openPage('history'));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'CAPTURE_STATE') {
    renderState(msg.state);
  }
});

const siteDot = document.getElementById('site-dot');
const siteDomain = document.getElementById('site-domain');
const siteStatus = document.getElementById('site-status');
let activeTabUrl = '';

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

function classifyPage(url = '') {
  if (!url) return { restricted: true, label: 'No active tab', badge: 'IDLE', hint: '' };
  if (isNewTabUrl(url)) {
    return { restricted: false, label: 'New Tab (viewport)', badge: 'READY', hint: '' };
  }
  if (url.startsWith('chrome-extension://') || url.startsWith('extension://')) {
    return {
      restricted: true,
      label: 'Extension page',
      badge: 'SWITCH TAB',
      hint: 'Switch to any website tab (e.g. github.com) to capture it.',
    };
  }
  if (
    url.startsWith('https://chrome.google.com/webstore') ||
    url.startsWith('https://chromewebstore.google.com') ||
    url.startsWith('https://microsoftedge.microsoft.com/addons')
  ) {
    return {
      restricted: true,
      label: 'Web Store page',
      badge: 'RESTRICTED',
      hint: 'Chrome blocks extensions from capturing the Web Store.',
    };
  }
  const systemPrefixes = ['chrome://', 'edge://', 'about:', 'devtools://', 'view-source:', 'chrome-search://'];
  if (systemPrefixes.some((p) => url.startsWith(p))) {
    return {
      restricted: true,
      label: 'Browser settings page',
      badge: 'RESTRICTED',
      hint: 'Chrome blocks capture on internal browser pages. Open any website tab.',
    };
  }
  return { restricted: false, label: extractDomain(url), badge: 'READY', hint: '' };
}

async function renderActiveTabInfo() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabUrl = tab?.url || '';
    const info = classifyPage(activeTabUrl);
    siteDot.classList.toggle('blocked', info.restricted);
    siteDomain.textContent = info.label;
    siteStatus.textContent = info.badge;

    document.getElementById('btn-full').disabled = info.restricted;
    document.getElementById('btn-visible').disabled = info.restricted;
    document.getElementById('btn-region').disabled = info.restricted;

    const screenBtn = document.getElementById('btn-screen');
    if (info.restricted && info.hint) {
      errorBox.textContent = info.hint;
      errorBox.classList.remove('hidden');
      screenBtn.classList.remove('btn-ghost');
      screenBtn.classList.add('btn-primary');
      screenBtn.textContent = 'Capture This Restricted Tab (Screen Picker)';
    } else {
      errorBox.classList.add('hidden');
      screenBtn.classList.remove('btn-primary');
      screenBtn.classList.add('btn-ghost');
    }
  } catch {
    siteDomain.textContent = 'Active tab';
    siteStatus.textContent = 'READY';
  }
}

(async () => {
  const settings = await loadSettings();
  applyTheme(settings.theme);
  await renderActiveTabInfo();
  const res = await chrome.runtime.sendMessage({ type: 'GET_CAPTURE_STATE' }).catch(() => null);
  if (res?.state && !document.getElementById('btn-full').disabled) {
    renderState(res.state);
  }
  await renderRecent();
})();
