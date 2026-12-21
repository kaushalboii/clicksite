import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadEngineFromBytes } from '../src/lib/wasm-engine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const wasmPath = join(__dirname, '..', 'dist', 'wasm', 'clicksite_engine.wasm');

async function loadTestEngine() {
  const bytes = readFileSync(wasmPath);
  return loadEngineFromBytes(bytes);
}

test('WASM engine loads and reports expected version', async () => {
  const engine = await loadTestEngine();
  assert.equal(engine.version, 10000);
});

test('WASM overlap detection matches shifted frame accurately', async () => {
  const engine = await loadTestEngine();
  const w = 160;
  const h = 120;
  const make = (yOff) => {
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const gy = y + yOff;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        out[i] = (x * 7 + gy * 13) & 255;
        out[i + 1] = (x * 11 + gy * 5) & 255;
        out[i + 2] = (x * 3 + gy * 19) & 255;
        out[i + 3] = 255;
      }
    }
    return out;
  };
  const prev = make(0);
  const curr = make(78); // true overlap = 42px
  const res = engine.findVerticalOverlap(prev, w, h, curr, w, h, 35, 25);
  assert.equal(res.overlap, 42);
  assert.equal(res.scoreMadX100, 0);
});

test('WASM trim, pixelate, blur, and spotlight filters work cleanly', async () => {
  const engine = await loadTestEngine();
  const w = 64;
  const h = 64;
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 10; y < 50; y++) {
    for (let x = 12; x < 52; x++) {
      const i = (y * w + x) * 4;
      data[i] = 20;
      data[i + 1] = 120;
      data[i + 2] = 230;
    }
  }
  const bounds = engine.detectTrimBounds(new Uint8Array(data.buffer), w, h, 4);
  assert.deepEqual(bounds, { x: 12, y: 10, w: 40, h: 40 });

  const imgData = { data, width: w, height: h };
  engine.pixelateRegion(imgData, { x: 12, y: 10, w: 20, h: 20 }, 8);
  engine.boxBlurRegion(imgData, { x: 20, y: 20, w: 20, h: 20 }, 3, 2);
  engine.dimOutsideRegion(imgData, { x: 12, y: 10, w: 40, h: 40 }, 60);
  assert.ok(data[0] < 120, 'outside pixel should be dimmed by spotlight');
});

test('WASM PDF 1.4 generator outputs valid multi-page PDF bytes', async () => {
  const engine = await loadTestEngine();
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const pdf = engine.buildPdf({
    pages: [
      { jpegBytes: fakeJpeg, width: 1280, height: 1800, footer: 'example.com · Page test' },
      { jpegBytes: fakeJpeg, width: 1280, height: 900, footer: 'example.com · Page test' },
    ],
    widthPt: 595.28,
    heightPt: 841.89,
    marginPt: 18,
    title: 'ClickSite Smoke PDF',
    autoFitPage: false,
  });
  const text = new TextDecoder().decode(pdf);
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.ok(text.endsWith('%%EOF\n'));
  assert.ok(text.includes('/Count 2'));
  assert.ok(text.includes('/Filter /DCTDecode'));
});

test('WASM built-in benchmark runs in single-digit/low milliseconds', async () => {
  const engine = await loadTestEngine();
  const res = engine.runBenchmark();
  assert.equal(res.overlapFound, 200);
  assert.ok(res.totalMs >= 0 && res.totalMs < 2000);
});
