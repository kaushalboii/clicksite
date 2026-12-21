import { loadSettings } from '../lib/settings.js';
import { generateId, saveSession } from '../lib/db.js';

const MIN_CAPTURE_INTERVAL_MS = 530; // Respect Chrome's MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (2/s)
let lastCaptureAt = 0;
let cancelRequested = false;
let activeRegionTab = null;

let currentState = {
  status: 'idle', // 'idle' | 'preparing' | 'selecting' | 'capturing' | 'stitching' | 'done' | 'error' | 'cancelled'
  mode: 'full',
  progress: 0,
  step: 0,
  totalSteps: 0,
  startedAt: 0,
  message: '',
  error: '',
  url: '',
  title: '',
  captureId: '',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setState(patch) {
  currentState = { ...currentState, ...patch };
  chrome.runtime.sendMessage({ type: 'CAPTURE_STATE', state: currentState }).catch(() => {});
  updateBadge(currentState);
}

function updateBadge(st) {
  if (st.status === 'capturing' || st.status === 'preparing' || st.status === 'stitching') {
    const pct = st.totalSteps > 0 ? `${Math.min(99, Math.round(st.progress))}%` : '…';
    chrome.action.setBadgeText({ text: pct }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#0a0a0a' }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: '#ffffff' }).catch(() => {});
  } else if (st.status === 'selecting') {
    chrome.action.setBadgeText({ text: 'SEL' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#171717' }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: '#ffffff' }).catch(() => {});
  } else if (st.status === 'error') {
    chrome.action.setBadgeText({ text: '!' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#0a0a0a' }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: '#ffffff' }).catch(() => {});
    setTimeout(() => {
      if (currentState.status === 'error') {
        chrome.action.setBadgeText({ text: '' }).catch(() => {});
      }
    }, 3500);
  } else {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }
}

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

function isCapturableUrl(url = '') {
  if (!url) return false;
  if (isNewTabUrl(url)) return true;
  const blocked = [
    'chrome://',
    'chrome-extension://',
    'edge://',
    'about:',
    'devtools://',
    'view-source:',
    'chrome-search://',
    'https://chrome.google.com/webstore',
    'https://chromewebstore.google.com',
    'https://microsoftedge.microsoft.com/addons',
  ];
  return !blocked.some((prefix) => url.startsWith(prefix));
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function friendlyCaptureError(err, url = '') {
  const msg = err?.message || String(err);
  if (url.startsWith('file://') && (msg.includes('Cannot access') || msg.includes('extensions gallery'))) {
    return 'Enable "Allow access to file URLs" in chrome://extensions → ClickSite → Details to capture local files.';
  }
  if (msg.includes('Cannot access a chrome://') || msg.includes('Cannot access contents of url')) {
    return 'Chrome blocks extensions from capturing this page type. Try a regular website.';
  }
  if (msg.includes('No tab with id')) {
    return 'The target tab was closed before capture finished.';
  }
  return msg;
}

async function injectAgent(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['src/content/capture-agent.js'],
  });
}

async function captureVisibleThrottled(windowId, attempts = 4) {
  for (let i = 0; i < attempts; i += 1) {
    const elapsed = Date.now() - lastCaptureAt;
    if (elapsed < MIN_CAPTURE_INTERVAL_MS) {
      await sleep(MIN_CAPTURE_INTERVAL_MS - elapsed);
    }
    try {
      lastCaptureAt = Date.now();
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg.includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND') && i < attempts - 1) {
        await sleep(320 * (i + 1));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Exceeded capture retries');
}

async function openEditorForSession(sessionId) {
  const url = chrome.runtime.getURL(`src/editor/editor.html?session=${encodeURIComponent(sessionId)}`);
  await chrome.tabs.create({ url });
}

async function captureVisibleMode(tab) {
  const startedAt = Date.now();
  setState({
    status: 'capturing',
    mode: 'visible',
    progress: 40,
    step: 1,
    totalSteps: 1,
    startedAt,
    message: 'Capturing visible viewport…',
    error: '',
    url: tab.url || '',
    title: tab.title || 'Capture',
  });

  const dataUrl = await captureVisibleThrottled(tab.windowId);
  const sessionId = generateId('sess');
  await saveSession({
    id: sessionId,
    mode: 'visible',
    url: tab.url || '',
    title: tab.title || 'Visible Capture',
    createdAt: Date.now(),
    durationMs: Date.now() - startedAt,
    scrollType: 'viewport',
    totalWidth: 0,
    totalHeight: 0,
    dpr: 1,
    cropRect: null,
    tiles: [{ dataUrl, scrollX: 0, scrollY: 0, offsetX: 0, offsetY: 0, viewportWidth: 0, viewportHeight: 0 }],
  });

  setState({ status: 'done', progress: 100, message: 'Opening editor…', captureId: sessionId });
  await openEditorForSession(sessionId);
  setTimeout(() => {
    if (currentState.status === 'done') setState({ status: 'idle', progress: 0, message: '' });
  }, 1500);
}

async function startRegionMode(tab) {
  await injectAgent(tab.id);
  activeRegionTab = { id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || 'Region Capture' };
  setState({
    status: 'selecting',
    mode: 'region',
    progress: 0,
    step: 0,
    totalSteps: 1,
    startedAt: Date.now(),
    message: 'Drag on the page to select a region',
    error: '',
    url: tab.url || '',
    title: tab.title || 'Region Capture',
  });
  await chrome.tabs.sendMessage(tab.id, { type: 'START_REGION_SELECT' });
}

async function finishRegionCapture(msg) {
  const tabInfo = activeRegionTab;
  activeRegionTab = null;
  if (!tabInfo) return;

  try {
    const startedAt = Date.now();
    setState({ status: 'capturing', mode: 'region', progress: 50, message: 'Capturing selected region…' });
    const dataUrl = await captureVisibleThrottled(tabInfo.windowId);
    const sessionId = generateId('sess');
    await saveSession({
      id: sessionId,
      mode: 'region',
      url: msg.url || tabInfo.url,
      title: msg.title || tabInfo.title,
      createdAt: Date.now(),
      durationMs: Date.now() - startedAt,
      scrollType: 'region',
      totalWidth: msg.windowWidth || 0,
      totalHeight: msg.windowHeight || 0,
      dpr: msg.dpr || 1,
      cropRect: msg.rect,
      tiles: [{ dataUrl, scrollX: 0, scrollY: 0, offsetX: 0, offsetY: 0, viewportWidth: msg.windowWidth || 0, viewportHeight: msg.windowHeight || 0 }],
    });
    setState({ status: 'done', progress: 100, message: 'Opening editor…', captureId: sessionId });
    await openEditorForSession(sessionId);
    setTimeout(() => {
      if (currentState.status === 'done') setState({ status: 'idle', progress: 0, message: '' });
    }, 1500);
  } catch (err) {
    setState({ status: 'error', error: err?.message || 'Failed to capture region.' });
  }
}

async function captureFullPageMode(tab) {
  const settings = await loadSettings();
  const startedAt = Date.now();
  cancelRequested = false;

  setState({
    status: 'preparing',
    mode: 'full',
    progress: 2,
    step: 0,
    totalSteps: 0,
    startedAt,
    message: 'Inspecting page layout…',
    error: '',
    url: tab.url || '',
    title: tab.title || 'Capture',
  });

  await injectAgent(tab.id);
  const prep = await chrome.tabs.sendMessage(tab.id, {
    type: 'PREPARE',
    options: {
      stickyMode: settings.stickyMode,
      hideScrollbars: settings.hideScrollbars,
      detectInnerScroller: settings.detectInnerScroller,
    },
  });

  if (!prep?.ok) {
    throw new Error(prep?.error || 'Could not inspect this page.');
  }

  const maxH = settings.maxCaptureHeightPx || 60000;
  let scrollHeight = Math.min(prep.scrollHeight, maxH);
  const viewportHeight = Math.max(100, prep.viewportHeight);
  const viewportWidth = Math.max(100, prep.viewportWidth);

  // Use slight overlap (~6%) so Rust/WASM seam alignment catches sub-pixel/lazy shifts.
  const overlapCss = settings.wasmSeamAlign ? Math.min(64, Math.max(24, Math.round(viewportHeight * 0.06))) : 0;
  const stepY = Math.max(80, viewportHeight - overlapCss);
  const MAX_TILES = 200;
  let yPositions = buildYPositions(scrollHeight, viewportHeight, stepY, MAX_TILES);

  const tiles = [];
  const truncated = prep.scrollHeight > maxH;

  try {
    for (let idx = 0; idx < yPositions.length; idx += 1) {
      if (cancelRequested) {
        setState({ status: 'cancelled', progress: 0, message: 'Capture cancelled' });
        setTimeout(() => {
          if (currentState.status === 'cancelled') setState({ status: 'idle', message: '' });
        }, 1200);
        return;
      }

      const targetY = yPositions[idx];
      const isFirst = idx === 0;
      const isLast = idx === yPositions.length - 1;

      setState({
        status: 'capturing',
        mode: 'full',
        step: idx + 1,
        totalSteps: yPositions.length,
        progress: Math.round(((idx + 0.35) / yPositions.length) * 90),
        message: `Capturing section ${idx + 1} of ${yPositions.length}…`,
      });

      const scrollRes = await chrome.tabs.sendMessage(tab.id, {
        type: 'SCROLL_TO',
        x: 0,
        y: targetY,
        isFirst,
        isLast,
        settleDelayMs: settings.extraScrollDelayMs,
      });

      if (!scrollRes?.ok) {
        throw new Error(scrollRes?.error || 'Scroll step failed.');
      }

      // If lazy content expanded the page while scrolling (even a few px at the footer!), capture it too.
      const newHeight = Math.min(scrollRes.scrollHeight || scrollHeight, maxH);
      if (newHeight > scrollHeight + 2 && yPositions.length < MAX_TILES) {
        scrollHeight = newHeight;
        const maxY = Math.max(0, scrollHeight - viewportHeight);
        const lastScheduled = yPositions[yPositions.length - 1];
        if (maxY > lastScheduled + 2) {
          let nextY = lastScheduled + stepY;
          while (nextY < maxY && yPositions.length < MAX_TILES) {
            yPositions.push(nextY);
            nextY += stepY;
          }
          if (yPositions[yPositions.length - 1] < maxY && yPositions.length < MAX_TILES) {
            yPositions.push(maxY);
          }
        }
      }

      const dataUrl = await captureVisibleThrottled(tab.windowId);
      tiles.push({
        dataUrl,
        scrollX: Math.round(scrollRes.actualX || 0),
        scrollY: Math.round(scrollRes.actualY || 0),
        offsetX: scrollRes.offsetX || 0,
        offsetY: scrollRes.offsetY || 0,
        viewportWidth: scrollRes.viewportWidth || viewportWidth,
        viewportHeight: scrollRes.viewportHeight || viewportHeight,
        windowWidth: scrollRes.windowWidth || viewportWidth,
        windowHeight: scrollRes.windowHeight || viewportHeight,
      });

      // Prevent infinite loop if page refuses to scroll further.
      if (idx > 0 && Math.abs(scrollRes.actualY - tiles[idx - 1].scrollY) < 2 && targetY > scrollRes.actualY + 10) {
        break;
      }

      setState({
        progress: Math.round(((idx + 1) / yPositions.length) * 90),
      });
    }
  } finally {
    await chrome.tabs.sendMessage(tab.id, { type: 'RESTORE' }).catch(() => {});
  }

  setState({
    status: 'stitching',
    progress: 94,
    message: 'Handing off to Rust/WASM stitcher…',
  });

  const sessionId = generateId('sess');
  await saveSession({
    id: sessionId,
    mode: 'full',
    url: prep.url || tab.url || '',
    title: prep.title || tab.title || 'Full Page Capture',
    createdAt: Date.now(),
    durationMs: Date.now() - startedAt,
    scrollType: prep.isInnerScroller ? 'inner-container' : 'document',
    totalWidth: viewportWidth,
    totalHeight: scrollHeight,
    truncated,
    dpr: prep.dpr || 1,
    cropRect: null,
    wasmSeamAlign: settings.wasmSeamAlign,
    tiles,
  });

  setState({ status: 'done', progress: 100, message: 'Opening editor…', captureId: sessionId });
  await openEditorForSession(sessionId);
  setTimeout(() => {
    if (currentState.status === 'done') setState({ status: 'idle', progress: 0, message: '' });
  }, 1500);
}

function buildYPositions(scrollHeight, viewportHeight, stepY, maxTiles = 200) {
  const maxY = Math.max(0, scrollHeight - viewportHeight);
  if (maxY <= 2) return [0];
  const positions = [0];
  let y = stepY;
  while (y < maxY && positions.length < maxTiles) {
    positions.push(y);
    y += stepY;
  }
  if (positions[positions.length - 1] < maxY && positions.length < maxTiles) {
    positions.push(maxY);
  }
  return positions;
}

async function startCapture(mode = 'full') {
  if (currentState.status === 'capturing' || currentState.status === 'preparing') {
    return { ok: false, error: 'A capture is already in progress.' };
  }

  const tab = await getActiveTab();
  if (!tab?.id) {
    setState({ status: 'error', error: 'No active browser tab found.' });
    return { ok: false, error: 'No active browser tab found.' };
  }

  if (!isCapturableUrl(tab.url)) {
    const err =
      tab.url?.startsWith('chrome-extension://')
        ? 'Switch to any website tab (e.g. github.com) to capture it.'
        : 'Chrome blocks extensions on internal browser pages and the Web Store.';
    setState({ status: 'error', error: err, message: err, url: tab.url || '' });
    return { ok: false, error: err };
  }

  try {
    if (mode === 'visible') {
      await captureVisibleMode(tab);
    } else if (isNewTabUrl(tab.url)) {
      // Chrome blocks scripting injection on New Tab, but allows visible screenshot capture via activeTab.
      if (mode === 'region') {
        setState({ status: 'error', error: 'Region drag overlay is disabled on New Tab — capturing full visible viewport instead.' });
      }
      await captureVisibleMode(tab);
    } else if (mode === 'region') {
      await startRegionMode(tab);
    } else {
      await captureFullPageMode(tab);
    }
    return { ok: true };
  } catch (err) {
    const msg = friendlyCaptureError(err, tab.url);
    setState({ status: 'error', error: msg, message: msg });
    return { ok: false, error: msg };
  }
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'capture-full-page') startCapture('full');
  else if (command === 'capture-visible') startCapture('visible');
  else if (command === 'capture-region') startCapture('region');
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'GET_CAPTURE_STATE') {
    sendResponse({ ok: true, state: currentState });
    return false;
  }

  if (msg.type === 'START_CAPTURE') {
    startCapture(msg.mode || 'full').then(sendResponse);
    return true;
  }

  if (msg.type === 'CANCEL_CAPTURE') {
    cancelRequested = true;
    if (activeRegionTab?.id) {
      chrome.tabs.sendMessage(activeRegionTab.id, { type: 'CANCEL_REGION_SELECT' }).catch(() => {});
      activeRegionTab = null;
      setState({ status: 'cancelled', progress: 0, message: 'Selection cancelled' });
      setTimeout(() => {
        if (currentState.status === 'cancelled') setState({ status: 'idle', message: '' });
      }, 1000);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'REGION_SELECTED') {
    finishRegionCapture(msg);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'REGION_CANCELLED') {
    activeRegionTab = null;
    setState({ status: 'cancelled', progress: 0, message: 'Selection cancelled' });
    setTimeout(() => {
      if (currentState.status === 'cancelled') setState({ status: 'idle', message: '' });
    }, 1000);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'DOWNLOAD_URL') {
    const filename = msg.subfolder ? `${msg.subfolder}/${msg.filename}` : msg.filename;
    chrome.downloads
      .download({ url: msg.url, filename, saveAs: Boolean(msg.saveAs) })
      .then((downloadId) => sendResponse({ ok: true, downloadId }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'OPEN_PAGE') {
    const page = msg.page || 'options';
    const path =
      page === 'history'
        ? 'src/history/history.html'
        : page === 'options'
          ? 'src/options/options.html'
          : page === 'screen'
            ? 'src/screen/screen.html'
            : 'src/editor/editor.html';
    chrome.tabs.create({ url: chrome.runtime.getURL(path) });
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
