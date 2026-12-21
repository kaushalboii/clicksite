(() => {
  if (window.__clicksiteAgentLoaded) return;
  window.__clicksiteAgentLoaded = true;

  const STYLE_ID = '__clicksite_capture_style__';
  const OVERLAY_ID = '__clicksite_region_overlay__';

  let state = null;
  let regionCleanup = null;
  let captureKeyCleanup = null;

  function rafWait(count = 2) {
    return new Promise((resolve) => {
      let i = 0;
      const step = () => {
        i += 1;
        if (i >= count) resolve();
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  function findScrollTarget(detectInner) {
    const docEl = document.scrollingElement || document.documentElement;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const docScrollable = Math.max(
      docEl.scrollHeight,
      document.body ? document.body.scrollHeight : 0,
    );

    if (!detectInner) {
      return { el: docEl, isWindow: true };
    }

    // If the document itself meaningfully scrolls taller than 1.25x viewport, prefer it unless
    // it's locked with overflow: hidden.
    const rootOverflow = getComputedStyle(document.documentElement).overflowY;
    const bodyOverflow = document.body ? getComputedStyle(document.body).overflowY : 'visible';
    const windowLocked = rootOverflow === 'hidden' && bodyOverflow === 'hidden';

    if (!windowLocked && docScrollable > vh * 1.15) {
      return { el: docEl, isWindow: true };
    }

    // Handle SPAs that lock <html> and make <body> itself the scroller.
    if (
      document.body &&
      (bodyOverflow === 'auto' || bodyOverflow === 'scroll' || bodyOverflow === 'overlay') &&
      document.body.scrollHeight > document.body.clientHeight + 80
    ) {
      return { el: document.body, isWindow: false };
    }

    let bestEl = null;
    let bestScore = 0;
    const candidates = document.querySelectorAll('main, article, section, div');
    for (const el of candidates) {
      if (el === document.body || el === document.documentElement) continue;
      if (el.scrollHeight <= el.clientHeight + 80) continue;
      const style = getComputedStyle(el);
      const oy = style.overflowY;
      if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < vw * 0.45 || rect.height < vh * 0.45) continue;
      const areaRatio = (rect.width * rect.height) / Math.max(1, vw * vh);
      const score = areaRatio * (el.scrollHeight - el.clientHeight);
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }

    if (bestEl) {
      return { el: bestEl, isWindow: false };
    }
    return { el: docEl, isWindow: true };
  }

  function classifyFixedElements() {
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const items = [];
    const all = document.body ? document.body.getElementsByTagName('*') : [];

    // Cap scan for extremely huge DOMs to stay instant.
    const limit = Math.min(all.length, 6000);
    for (let i = 0; i < limit; i += 1) {
      const el = all[i];
      if (el.id === OVERLAY_ID || el.id === STYLE_ID) continue;
      const style = getComputedStyle(el);
      const pos = style.position;
      if (pos !== 'fixed' && pos !== 'sticky') continue;
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;
      // Ignore full-screen decorative backdrops so we don't hide the page itself.
      if (rect.width >= vw * 0.95 && rect.height >= vh * 0.9) continue;

      const isTop = rect.top <= 140 && rect.height <= 320;
      const isBottom = vh - rect.bottom <= 140 && rect.height <= 320;
      let role = 'other';
      if (isTop) role = 'top';
      else if (isBottom) role = 'bottom';

      items.push({
        el,
        role,
        prevVisibility: el.style.visibility,
        prevPriority: el.style.getPropertyPriority('visibility'),
        pos,
      });
    }
    return items;
  }

  function applyFixedVisibility(fixedItems, stickyMode, isFirst, isLast) {
    if (!fixedItems || !fixedItems.length || stickyMode === 'keep') return;
    for (const item of fixedItems) {
      let show = false;
      if (stickyMode === 'hide') {
        show = false;
      } else if (isFirst) {
        // On frame 0, show everything except fixed bottom bars on multi-frame pages so
        // sidebars, hero widgets, and top navbars are NEVER missing.
        show = !(item.role === 'bottom' && !isLast);
      } else if (isLast) {
        // On the final frame, keep bottom bars visible; hide top/floating duplicates.
        show = item.role === 'bottom';
      } else if (item.pos === 'sticky' && item.role !== 'top') {
        // Mid-page sticky section headers stay visible at their natural position.
        show = true;
      } else {
        show = false;
      }

      if (show) {
        if (item.prevVisibility) {
          item.el.style.setProperty('visibility', item.prevVisibility, item.prevPriority);
        } else {
          item.el.style.removeProperty('visibility');
        }
      } else {
        item.el.style.setProperty('visibility', 'hidden', 'important');
      }
    }
  }

  function restoreFixedVisibility(fixedItems) {
    if (!fixedItems) return;
    for (const item of fixedItems) {
      if (item.prevVisibility) {
        item.el.style.setProperty('visibility', item.prevVisibility, item.prevPriority);
      } else {
        item.el.style.removeProperty('visibility');
      }
    }
  }

  function injectCaptureStyle(hideScrollbars) {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.documentElement.appendChild(style);
    }
    const scrollbarCss = hideScrollbars
      ? `
      html, body, * {
        scrollbar-width: none !important;
      }
      html::-webkit-scrollbar, body::-webkit-scrollbar, *::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }
    `
      : '';
    style.textContent = `
      html, body, * {
        scroll-behavior: auto !important;
      }
      ${scrollbarCss}
    `;
  }

  function removeCaptureStyle() {
    const style = document.getElementById(STYLE_ID);
    if (style) style.remove();
  }

  function forceEagerImages() {
    const imgs = document.querySelectorAll('img[loading="lazy"]');
    for (const img of imgs) {
      img.setAttribute('loading', 'eager');
    }
  }

  async function waitForVisibleImages(timeoutMs = 1200) {
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const pending = [];
    for (const img of document.images) {
      if (img.complete && img.naturalWidth > 0) continue;
      const r = img.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.bottom < -100 || r.top > vh + 200 || r.right < 0 || r.left > vw) continue;
      pending.push(
        new Promise((resolve) => {
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        }),
      );
    }
    if (!pending.length) return;
    await Promise.race([
      Promise.all(pending),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  function getMetrics(target) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (target.isWindow) {
      const el = document.scrollingElement || document.documentElement;
      const totalWidth = Math.max(
        vw,
        el.scrollWidth,
        document.documentElement.scrollWidth,
        document.body?.scrollWidth || 0,
      );
      const totalHeight = Math.max(
        vh,
        el.scrollHeight,
        document.documentElement.scrollHeight,
        document.body?.scrollHeight || 0,
        document.body?.offsetHeight || 0,
      );
      return {
        scrollWidth: totalWidth,
        scrollHeight: totalHeight,
        viewportWidth: vw,
        viewportHeight: vh,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        offsetX: 0,
        offsetY: 0,
        dpr: window.devicePixelRatio || 1,
        isInnerScroller: false,
      };
    }

    const rect = target.el.getBoundingClientRect();
    return {
      scrollWidth: target.el.scrollWidth,
      scrollHeight: target.el.scrollHeight,
      viewportWidth: Math.round(rect.width),
      viewportHeight: Math.round(rect.height),
      scrollX: target.el.scrollLeft,
      scrollY: target.el.scrollTop,
      offsetX: Math.round(rect.left),
      offsetY: Math.round(rect.top),
      dpr: window.devicePixelRatio || 1,
      isInnerScroller: true,
    };
  }

  function setScroll(target, x, y) {
    if (target.isWindow) {
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
      return { actualX: window.scrollX, actualY: window.scrollY };
    }
    target.el.scrollLeft = x;
    target.el.scrollTop = y;
    return { actualX: target.el.scrollLeft, actualY: target.el.scrollTop };
  }

  async function handlePrepare(options = {}) {
    if (state) {
      handleRestore();
    }
    const target = findScrollTarget(Boolean(options.detectInnerScroller));
    const origX = target.isWindow ? window.scrollX : target.el.scrollLeft;
    const origY = target.isWindow ? window.scrollY : target.el.scrollTop;
    const stickyMode = options.stickyMode || 'smart';
    injectCaptureStyle(options.hideScrollbars !== false);
    forceEagerImages();
    // Scroll to top before classifying fixed/sticky elements so positions match frame 0.
    setScroll(target, 0, 0);
    await rafWait(2);
    if (document.fonts?.ready) {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))]);
    }
    const fixedItems = classifyFixedElements();
    state = { target, origX, origY, fixedItems, stickyMode };

    // Allow pressing Escape on the page to cancel a full-page capture immediately.
    if (captureKeyCleanup) captureKeyCleanup();
    const onCaptureEsc = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        chrome.runtime.sendMessage({ type: 'CANCEL_CAPTURE' }).catch(() => {});
      }
    };
    window.addEventListener('keydown', onCaptureEsc, true);
    captureKeyCleanup = () => window.removeEventListener('keydown', onCaptureEsc, true);

    const metrics = getMetrics(target);
    return {
      ok: true,
      ...metrics,
      url: location.href,
      title: document.title || location.hostname || 'Capture',
    };
  }

  async function handleScrollTo(msg) {
    if (!state) return { ok: false, error: 'Agent not prepared' };
    const { x = 0, y = 0, isFirst = false, isLast = false, settleDelayMs = 0 } = msg;
    applyFixedVisibility(state.fixedItems, state.stickyMode, isFirst, isLast);
    const pos = setScroll(state.target, x, y);
    await rafWait(2);
    await waitForVisibleImages(1200);
    if (settleDelayMs > 0) {
      await new Promise((r) => setTimeout(r, settleDelayMs));
    }
    // Re-read after paint/image decode so lazy-loaded height expansion is caught.
    await rafWait(1);
    const metrics = getMetrics(state.target);
    return {
      ok: true,
      ...pos,
      scrollHeight: metrics.scrollHeight,
      viewportWidth: metrics.viewportWidth,
      viewportHeight: metrics.viewportHeight,
      windowWidth: window.innerWidth,
      windowHeight: window.innerHeight,
      offsetX: metrics.offsetX,
      offsetY: metrics.offsetY,
      dpr: metrics.dpr,
    };
  }

  function handleRestore() {
    if (captureKeyCleanup) {
      captureKeyCleanup();
      captureKeyCleanup = null;
    }
    if (state) {
      restoreFixedVisibility(state.fixedItems);
      setScroll(state.target, state.origX, state.origY);
      state = null;
    }
    removeCaptureStyle();
    return { ok: true };
  }

  function cancelRegionSelect() {
    if (regionCleanup) {
      regionCleanup();
      regionCleanup = null;
    }
  }

  function startRegionSelect() {
    cancelRegionSelect();

    const host = document.createElement('div');
    host.id = OVERLAY_ID;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:auto;';
    const shadow = host.attachShadow({ mode: 'closed' });

    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
        .backdrop {
          position: fixed; inset: 0; cursor: crosshair;
          background: rgba(9, 13, 22, 0.34);
          user-select: none; touch-action: none;
        }
        .hint {
          position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
          background: rgba(15, 23, 42, 0.92); color: #f8fafc;
          padding: 9px 16px; border-radius: 999px;
          font-size: 13px; font-weight: 500; letter-spacing: -0.01em;
          border: 1px solid rgba(148, 163, 184, 0.25);
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
          display: flex; align-items: center; gap: 10px;
          pointer-events: none;
        }
        .kbd {
          background: rgba(255,255,255,0.12); padding: 2px 7px; border-radius: 6px;
          font-size: 11px; color: #cbd5e1; font-weight: 600;
        }
        .box {
          position: fixed; display: none;
          border: 1.5px solid #ffffff;
          box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.52), 0 0 0 1px rgba(0, 0, 0, 0.45);
          background: rgba(255, 255, 255, 0.04);
          pointer-events: none;
        }
        .dims {
          position: fixed; display: none;
          background: #0a0a0a; color: #fafafa;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums;
          padding: 4px 8px; border-radius: 6px;
          border: 1px solid rgba(255, 255, 255, 0.25);
          pointer-events: none;
          box-shadow: 0 6px 16px rgba(0,0,0,0.45);
        }
      </style>
      <div class="backdrop" id="bd"></div>
      <div class="hint" id="hint">
        <span>Drag to select capture region</span>
        <span class="kbd">ESC to cancel</span>
      </div>
      <div class="box" id="box"></div>
      <div class="dims" id="dims"></div>
    `;

    const bd = shadow.getElementById('bd');
    const hint = shadow.getElementById('hint');
    const box = shadow.getElementById('box');
    const dims = shadow.getElementById('dims');

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let lastRect = null;

    const cleanup = () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      host.remove();
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelRegionSelect();
        chrome.runtime.sendMessage({ type: 'REGION_CANCELLED' }).catch(() => {});
      }
    };

    const onDown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      hint.style.display = 'none';
      bd.style.background = 'transparent';
      box.style.display = 'block';
      dims.style.display = 'block';
      updateBox(e.clientX, e.clientY);
    };

    const updateBox = (cx, cy) => {
      const x = Math.max(0, Math.min(startX, cx));
      const y = Math.max(0, Math.min(startY, cy));
      const w = Math.min(window.innerWidth - x, Math.abs(cx - startX));
      const h = Math.min(window.innerHeight - y, Math.abs(cy - startY));
      lastRect = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;

      const dpr = window.devicePixelRatio || 1;
      dims.textContent = `${Math.round(w * dpr)} × ${Math.round(h * dpr)} px`;
      const dy = y > 28 ? y - 28 : Math.min(window.innerHeight - 28, y + h + 8);
      const dx = Math.min(window.innerWidth - 110, Math.max(8, x));
      dims.style.left = `${dx}px`;
      dims.style.top = `${dy}px`;
    };

    const onMove = (e) => {
      if (!dragging) return;
      e.preventDefault();
      updateBox(e.clientX, e.clientY);
    };

    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      e.preventDefault();
      e.stopPropagation();
      updateBox(e.clientX, e.clientY);
      const rect = lastRect;
      cancelRegionSelect();

      if (!rect || rect.w < 8 || rect.h < 8) {
        chrome.runtime.sendMessage({ type: 'REGION_CANCELLED' }).catch(() => {});
        return;
      }

      // Give browser 2 paint frames to clear overlay before screenshot is captured.
      rafWait(3).then(() => {
        chrome.runtime
          .sendMessage({
            type: 'REGION_SELECTED',
            rect,
            dpr: window.devicePixelRatio || 1,
            windowWidth: window.innerWidth,
            windowHeight: window.innerHeight,
            title: document.title || location.hostname || 'Region Capture',
            url: location.href,
          })
          .catch(() => {});
      });
    };

    bd.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('keydown', onKeyDown, true);

    document.documentElement.appendChild(host);
    regionCleanup = cleanup;
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'PREPARE') {
      handlePrepare(msg.options)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    if (msg.type === 'SCROLL_TO') {
      handleScrollTo(msg)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    if (msg.type === 'RESTORE') {
      sendResponse(handleRestore());
      return false;
    }

    if (msg.type === 'START_REGION_SELECT') {
      sendResponse(startRegionSelect());
      return false;
    }

    if (msg.type === 'CANCEL_REGION_SELECT') {
      cancelRegionSelect();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
