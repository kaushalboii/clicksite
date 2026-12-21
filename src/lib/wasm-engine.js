/**
 * Zero-dependency WebAssembly bridge to ClickSite's Rust image & PDF engine.
 */

let enginePromise = null;
const textEncoder = new TextEncoder();

function wrapExports(instance) {
  const ex = instance.exports;

  const getU8 = () => new Uint8Array(ex.memory.buffer);
  const getU32 = () => new Uint32Array(ex.memory.buffer);

  function withBuffer(bytes, fn) {
    const len = bytes.byteLength;
    const ptr = ex.alloc(len);
    if (!ptr) throw new Error('WASM allocation failed');
    try {
      getU8().set(bytes, ptr);
      return fn(ptr, len);
    } finally {
      ex.dealloc(ptr, len);
    }
  }

  return {
    version: ex.get_engine_version(),

    /**
     * Finds pixel-exact vertical overlap between bottom of `prevRgba` and top of `currRgba`.
     */
    findVerticalOverlap(prevRgba, prevW, prevH, currRgba, currW, currH, expectedOverlap, searchRadius = 96) {
      const pLen = prevRgba.byteLength;
      const cLen = currRgba.byteLength;
      const pPtr = ex.alloc(pLen);
      const cPtr = ex.alloc(cLen);
      const sPtr = ex.alloc(4);
      if (!pPtr || !cPtr || !sPtr) {
        if (pPtr) ex.dealloc(pPtr, pLen);
        if (cPtr) ex.dealloc(cPtr, cLen);
        if (sPtr) ex.dealloc(sPtr, 4);
        throw new Error('WASM allocation failed');
      }
      try {
        const mem = getU8();
        mem.set(prevRgba, pPtr);
        mem.set(currRgba, cPtr);
        const overlap = ex.find_vertical_overlap(
          pPtr,
          prevW,
          prevH,
          cPtr,
          currW,
          currH,
          Math.max(0, Math.round(expectedOverlap)),
          Math.max(1, Math.round(searchRadius)),
          sPtr,
        );
        const score = getU32()[sPtr >> 2];
        return { overlap, scoreMadX100: score };
      } finally {
        ex.dealloc(pPtr, pLen);
        ex.dealloc(cPtr, cLen);
        ex.dealloc(sPtr, 4);
      }
    },

    /**
     * Computes normalized RGB frame diff in basis points (0..10000).
     */
    computeFrameDiffBp(rgbaA, rgbaB) {
      const pixelCount = Math.floor(Math.min(rgbaA.byteLength, rgbaB.byteLength) / 4);
      if (pixelCount <= 0) return 0;
      const len = pixelCount * 4;
      const aPtr = ex.alloc(len);
      const bPtr = ex.alloc(len);
      if (!aPtr || !bPtr) {
        if (aPtr) ex.dealloc(aPtr, len);
        if (bPtr) ex.dealloc(bPtr, len);
        throw new Error('WASM allocation failed');
      }
      try {
        const mem = getU8();
        mem.set(rgbaA.subarray(0, len), aPtr);
        mem.set(rgbaB.subarray(0, len), bPtr);
        return ex.compute_frame_diff_bp(aPtr, bPtr, pixelCount);
      } finally {
        ex.dealloc(aPtr, len);
        ex.dealloc(bPtr, len);
      }
    },

    /**
     * Detects uniform border margins and returns `{ x, y, w, h }` or `null` if unchanged.
     */
    detectTrimBounds(rgba, width, height, tolerance = 6) {
      const len = rgba.byteLength;
      const imgPtr = ex.alloc(len);
      const outPtr = ex.alloc(16);
      if (!imgPtr || !outPtr) {
        if (imgPtr) ex.dealloc(imgPtr, len);
        if (outPtr) ex.dealloc(outPtr, 16);
        throw new Error('WASM allocation failed');
      }
      try {
        getU8().set(rgba, imgPtr);
        const changed = ex.detect_trim_bounds(imgPtr, width, height, tolerance, outPtr);
        if (!changed) return null;
        const out = getU32();
        const base = outPtr >> 2;
        return { x: out[base], y: out[base + 1], w: out[base + 2], h: out[base + 3] };
      } finally {
        ex.dealloc(imgPtr, len);
        ex.dealloc(outPtr, 16);
      }
    },

    /**
     * Estimates dominant perimeter background color as `#rrggbb`.
     */
    detectDominantBg(rgba, width, height) {
      return withBuffer(rgba, (ptr) => {
        const packed = ex.detect_dominant_bg(ptr, width, height);
        return `#${(packed >>> 0).toString(16).padStart(6, '0')}`;
      });
    },

    /**
     * In-place mosaic pixelation on an `ImageData` object (or `{ data, width, height }`).
     */
    pixelateRegion(imageData, rect, blockSize = 14) {
      const bytes = new Uint8Array(
        imageData.data.buffer,
        imageData.data.byteOffset,
        imageData.data.byteLength,
      );
      withBuffer(bytes, (ptr, len) => {
        ex.pixelate_region(
          ptr,
          imageData.width,
          imageData.height,
          Math.max(0, Math.round(rect.x)),
          Math.max(0, Math.round(rect.y)),
          Math.max(0, Math.round(rect.w)),
          Math.max(0, Math.round(rect.h)),
          Math.max(2, Math.round(blockSize)),
        );
        bytes.set(getU8().subarray(ptr, ptr + len));
      });
      return imageData;
    },

    /**
     * In-place multi-pass separable box blur (smooth Gaussian approximation).
     */
    boxBlurRegion(imageData, rect, radius = 8, passes = 3) {
      const bytes = new Uint8Array(
        imageData.data.buffer,
        imageData.data.byteOffset,
        imageData.data.byteLength,
      );
      withBuffer(bytes, (ptr, len) => {
        ex.box_blur_region(
          ptr,
          imageData.width,
          imageData.height,
          Math.max(0, Math.round(rect.x)),
          Math.max(0, Math.round(rect.y)),
          Math.max(0, Math.round(rect.w)),
          Math.max(0, Math.round(rect.h)),
          Math.max(1, Math.round(radius)),
          Math.max(1, Math.round(passes)),
        );
        bytes.set(getU8().subarray(ptr, ptr + len));
      });
      return imageData;
    },

    /**
     * Spotlight focus: dims pixels outside `rect`.
     */
    dimOutsideRegion(imageData, rect, dimPercent = 62) {
      const bytes = new Uint8Array(
        imageData.data.buffer,
        imageData.data.byteOffset,
        imageData.data.byteLength,
      );
      withBuffer(bytes, (ptr, len) => {
        ex.dim_outside_region(
          ptr,
          imageData.width,
          imageData.height,
          Math.max(0, Math.round(rect.x)),
          Math.max(0, Math.round(rect.y)),
          Math.max(0, Math.round(rect.w)),
          Math.max(0, Math.round(rect.h)),
          Math.max(5, Math.min(95, Math.round(dimPercent))),
        );
        bytes.set(getU8().subarray(ptr, ptr + len));
      });
      return imageData;
    },

    /**
     * Assembles a valid multi-page PDF 1.4 directly from JPEG byte slices inside Rust/WASM.
     */
    buildPdf({ pages, widthPt = 595.28, heightPt = 841.89, marginPt = 18, title = 'ClickSite Capture', autoFitPage = false }) {
      const titleBytes = textEncoder.encode(title);
      const tPtr = titleBytes.length ? ex.alloc(titleBytes.length) : 0;
      if (tPtr) getU8().set(titleBytes, tPtr);

      const handle = ex.pdf_new(widthPt, heightPt, marginPt, tPtr, titleBytes.length);
      if (tPtr) ex.dealloc(tPtr, titleBytes.length);
      if (!handle) throw new Error('Failed to create PDF builder');

      try {
        for (const page of pages) {
          const jpegBytes =
            page.jpegBytes instanceof Uint8Array ? page.jpegBytes : new Uint8Array(page.jpegBytes);
          const footerBytes = page.footer ? textEncoder.encode(page.footer) : new Uint8Array(0);
          const jPtr = ex.alloc(jpegBytes.byteLength);
          const fPtr = footerBytes.length ? ex.alloc(footerBytes.length) : 0;
          try {
            getU8().set(jpegBytes, jPtr);
            if (fPtr) getU8().set(footerBytes, fPtr);
            const ok = ex.pdf_add_jpeg(
              handle,
              jPtr,
              jpegBytes.byteLength,
              page.width,
              page.height,
              autoFitPage ? 1 : 0,
              fPtr,
              footerBytes.length,
            );
            if (!ok) {
              throw new Error('WASM PDF engine rejected invalid JPEG page');
            }
          } finally {
            ex.dealloc(jPtr, jpegBytes.byteLength);
            if (fPtr) ex.dealloc(fPtr, footerBytes.length);
          }
        }

        const totalLen = ex.pdf_finish(handle);
        if (!totalLen) throw new Error('Failed to finalize PDF');
        const outPtr = ex.pdf_data_ptr(handle);
        return getU8().slice(outPtr, outPtr + totalLen);
      } finally {
        ex.pdf_free(handle);
      }
    },

    /**
     * Runs a quick real-world microbenchmark on synthetic RGBA frames to showcase WASM speed.
     */
    runBenchmark() {
      const w = 1280;
      const h = 240;
      const buf = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = (y * w + x) * 4;
          buf[i] = (x * 7 + y * 19) & 255;
          buf[i + 1] = (x * 13 + y * 31) & 255;
          buf[i + 2] = (x * 29 + y * 11) & 255;
          buf[i + 3] = 255;
        }
      }
      const shifted = new Uint8Array(w * h * 4);
      shifted.set(buf.subarray(40 * w * 4)); // true overlap = 200px

      const t0 = performance.now();
      const overlapRes = this.findVerticalOverlap(buf, w, h, shifted, w, h, 188, 48);
      const t1 = performance.now();
      this.detectTrimBounds(buf, w, h, 4);
      const t2 = performance.now();
      const fakeImg = { data: buf, width: w, height: h };
      this.boxBlurRegion(fakeImg, { x: 100, y: 20, w: 600, h: 160 }, 8, 3);
      const t3 = performance.now();

      return {
        resolution: `${w}×${h}`,
        overlapMs: +(t1 - t0).toFixed(2),
        overlapFound: overlapRes.overlap,
        trimMs: +(t2 - t1).toFixed(2),
        blurMs: +(t3 - t2).toFixed(2),
        totalMs: +(t3 - t0).toFixed(2),
      };
    },
  };
}

export async function loadWasmEngine() {
  if (enginePromise) return enginePromise;
  enginePromise = (async () => {
    const url =
      typeof chrome !== 'undefined' && chrome.runtime?.getURL
        ? chrome.runtime.getURL('wasm/clicksite_engine.wasm')
        : new URL('../wasm/clicksite_engine.wasm', import.meta.url).href;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch ClickSite WASM engine (${response.status})`);
    }
    const bytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return wrapExports(instance);
  })();
  return enginePromise;
}

export async function loadEngineFromBytes(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return wrapExports(instance);
}
