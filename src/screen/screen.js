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

async function openDisplayStream() {
  try {
    return await navigator.mediaDevices.getDisplayMedia({
      video: {
        displaySurface: 'browser',
        frameRate: { ideal: 30 },
      },
      audio: false,
      preferCurrentTab: false,
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (err) {
    // Only fall back on constraint errors, not when the user hits Cancel.
    if (err?.name === 'OverconstrainedError' || err?.name === 'TypeError') {
      return navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    }
    throw err;
  }
}

async function grabHighResFrame(stream, track) {
  // Prefer ImageCapture.grabFrame() for an instant 1:1 raw frame without waiting on static video callbacks.
  if (typeof ImageCapture === 'function') {
    try {
      const ic = new ImageCapture(track);
      const bitmap = await Promise.race([
        ic.grabFrame(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('grabFrame timeout')), 1200)),
      ]);
      if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close?.();
        return canvas;
      }
    } catch {
      // Fall back to <video> element path cleanly.
    }
  }

  const video = document.createElement('video');
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play();

  // Wait for loaded dimensions with a hard timeout so static pages never hang!
  if (!video.videoWidth || !video.videoHeight) {
    await Promise.race([
      new Promise((resolve) => {
        video.addEventListener('loadeddata', resolve, { once: true });
        video.addEventListener('playing', resolve, { once: true });
      }),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }

  // Wait one short tick (never block indefinitely on static tabs!)
  await new Promise((resolve) => setTimeout(resolve, 180));

  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) {
    throw new Error('Could not read frame from Chrome picker. Try again and select a visible tab or window.');
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(video, 0, 0, w, h);
  video.srcObject = null;
  return canvas;
}

async function captureViaDisplayMedia() {
  clearError();
  pickBtn.disabled = true;
  pickBtn.textContent = 'Select a tab in Chrome…';
  let stream = null;
  const startedAt = Date.now();

  try {
    stream = await openDisplayStream();
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('No video track received from Chrome picker.');

    if ('contentHint' in track) track.contentHint = 'text';

    pickBtn.textContent = 'Capturing 1:1 PNG…';
    const canvas = await grabHighResFrame(stream, track);

    // Stop sharing IMMEDIATELY after capturing the single frame.
    stream.getTracks().forEach((t) => t.stop());
    stream = null;

    const dataUrl = canvas.toDataURL('image/png');
    const trackSettings = track.getSettings?.() || {};
    const label = track.label || 'Tab Capture';
    const title = label.startsWith('window:') || label.startsWith('screen:') ? 'Tab Capture' : label;
    const sessionId = generateId('sess');

    await saveSession({
      id: sessionId,
      mode: 'screen',
      url: '',
      title,
      createdAt: Date.now(),
      durationMs: Date.now() - startedAt,
      scrollType: trackSettings.displaySurface || 'screen',
      totalWidth: canvas.width,
      totalHeight: canvas.height,
      dpr: window.devicePixelRatio || 1,
      cropRect: null,
      tiles: [
        {
          dataUrl,
          scrollX: 0,
          scrollY: 0,
          offsetX: 0,
          offsetY: 0,
          viewportWidth: canvas.width,
          viewportHeight: canvas.height,
        },
      ],
    });

    location.replace(
      chrome.runtime.getURL(`src/editor/editor.html?session=${encodeURIComponent(sessionId)}`),
    );
  } catch (err) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (err?.name === 'NotAllowedError') {
      showError('Cancelled — click Capture Tab whenever you are ready.');
    } else {
      showError(err?.message || 'Capture failed. Please try again.');
    }
    pickBtn.disabled = false;
    pickBtn.textContent = 'Capture Tab';
  }
}

pickBtn.addEventListener('click', captureViaDisplayMedia);
document.getElementById('btn-close').addEventListener('click', () => window.close());

(async () => {
  const settings = await loadSettings();
  applyTheme(settings.theme);
  // If opened as an automatic fallback (?auto=1), launch Chrome's picker immediately.
  if (new URLSearchParams(location.search).get('auto') === '1') {
    captureViaDisplayMedia();
  }
})();
