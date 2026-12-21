import { applyTheme, loadSettings } from '../lib/settings.js';
import { generateId, saveSession } from '../lib/db.js';

const pickBtn = document.getElementById('btn-pick');
const errBox = document.getElementById('err-box');

function showError(msg) {
  errBox.textContent = msg;
  errBox.classList.remove('hidden');
}

function clearError() {
  errBox.classList.add('hidden');
}

async function captureViaDisplayMedia() {
  clearError();
  pickBtn.disabled = true;
  pickBtn.textContent = 'Waiting for selection…';
  let stream = null;
  const startedAt = Date.now();

  try {
    const dpr = window.devicePixelRatio || 1;
    const idealW = Math.max(2560, Math.round((window.screen?.width || 1920) * dpr));
    const idealH = Math.max(1440, Math.round((window.screen?.height || 1080) * dpr));

    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        displaySurface: 'browser',
        width: { ideal: idealW, max: 7680 },
        height: { ideal: idealH, max: 4320 },
        frameRate: { ideal: 30, max: 60 },
        resizeMode: 'none',
      },
      audio: false,
      preferCurrentTab: false,
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });

    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('No video track received from Chrome picker.');

    // Hint Chrome to optimize frame clarity for sharp text & UI screenshots (not motion).
    if ('contentHint' in track) {
      track.contentHint = 'text';
    }

    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();

    // Wait for a clean, fully decoded video frame so we never grab an early blurry/blank frame.
    if (typeof video.requestVideoFrameCallback === 'function') {
      await new Promise((resolve) => video.requestVideoFrameCallback(() => resolve()));
      await new Promise((resolve) => video.requestVideoFrameCallback(() => resolve()));
    } else {
      await new Promise((r) => setTimeout(r, 260));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }

    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) throw new Error('Could not read video frame dimensions.');

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false; // Exact 1:1 native pixel capture
    ctx.drawImage(video, 0, 0, w, h);

    // Stop sharing immediately after grabbing the single frame.
    stream.getTracks().forEach((t) => t.stop());
    stream = null;

    const dataUrl = canvas.toDataURL('image/png');
    const settings = track.getSettings?.() || {};
    const label = track.label || 'Screen Capture';
    const sessionId = generateId('sess');

    await saveSession({
      id: sessionId,
      mode: 'screen',
      url: '',
      title: label.startsWith('window:') || label.startsWith('screen:') ? 'Screen Capture' : label,
      createdAt: Date.now(),
      durationMs: Date.now() - startedAt,
      scrollType: settings.displaySurface || 'screen',
      totalWidth: w,
      totalHeight: h,
      dpr: window.devicePixelRatio || 1,
      cropRect: null,
      tiles: [
        {
          dataUrl,
          scrollX: 0,
          scrollY: 0,
          offsetX: 0,
          offsetY: 0,
          viewportWidth: w,
          viewportHeight: h,
        },
      ],
    });

    location.replace(
      chrome.runtime.getURL(`src/editor/editor.html?session=${encodeURIComponent(sessionId)}`),
    );
  } catch (err) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (err?.name === 'NotAllowedError') {
      showError('Selection cancelled. Click the button above whenever you want to pick a tab, window, or screen.');
    } else {
      showError(err?.message || 'Screen capture failed.');
    }
    pickBtn.disabled = false;
    pickBtn.textContent = 'Choose Tab, Window or Screen';
  }
}

pickBtn.addEventListener('click', captureViaDisplayMedia);
document.getElementById('btn-close').addEventListener('click', () => window.close());

(async () => {
  const settings = await loadSettings();
  applyTheme(settings.theme);
})();
