import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SETTINGS,
  extractDomain,
  formatFilename,
  getPdfPageMetrics,
  sanitizeSettings,
} from '../src/lib/settings.js';

test('sanitizeSettings clamps out-of-range values safely', () => {
  const res = sanitizeSettings({
    theme: 'invalid',
    jpegQuality: 200,
    extraScrollDelayMs: -50,
    maxHistoryItems: 9999,
    downloadSubfolder: 'my/bad:folder*',
  });
  assert.equal(res.theme, 'system');
  assert.equal(res.jpegQuality, 100);
  assert.equal(res.extraScrollDelayMs, 0);
  assert.equal(res.maxHistoryItems, 200);
  assert.equal(res.downloadSubfolder, 'my-bad-folder');
});

test('formatFilename replaces tokens and sanitizes illegal characters', () => {
  const name = formatFilename(
    '{domain}-{title}-{mode}-{width}x{height}',
    {
      url: 'https://www.github.com/kaushalboii/clicksite',
      title: 'ClickSite: Fast Capture / v1?',
      mode: 'full',
      width: 1440,
      height: 5200,
      createdAt: new Date(2026, 11, 21, 15, 20, 5).getTime(),
    },
    'png',
  );
  assert.equal(name, 'github.com-ClickSite-Fast-Capture-v1-full-1440x5200.png');
});

test('extractDomain strips www prefix cleanly', () => {
  assert.equal(extractDomain('https://www.example.org/docs'), 'example.org');
  assert.equal(extractDomain('not-a-url'), 'page');
});

test('getPdfPageMetrics handles landscape and auto-fit modes', () => {
  const a4Land = getPdfPageMetrics({
    ...DEFAULT_SETTINGS,
    pdfPaperSize: 'a4',
    pdfOrientation: 'landscape',
    pdfMargin: 'compact',
  });
  assert.equal(a4Land.widthPt, 841.89);
  assert.equal(a4Land.heightPt, 595.28);
  assert.equal(a4Land.autoFitPage, false);

  const auto = getPdfPageMetrics({
    ...DEFAULT_SETTINGS,
    pdfPaperSize: 'auto',
    pdfOrientation: 'portrait',
    pdfMargin: 'none',
  });
  assert.equal(auto.autoFitPage, true);
  assert.equal(auto.marginPt, 0);
});
