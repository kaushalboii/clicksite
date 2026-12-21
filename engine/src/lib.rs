//! ClickSite high-performance image processing & PDF engine compiled to WebAssembly.
//! Zero external dependencies for instant builds, tiny binary size, and full auditability.

pub mod format;
pub mod pdf;

use pdf::PdfBuilder;
use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::slice;

/// Returns encoded version integer (1.0.0 => 10000).
#[no_mangle]
pub extern "C" fn get_engine_version() -> u32 {
    10_000
}

/// Allocates `len` bytes inside WASM linear memory for JS zero-copy writes.
///
/// # Safety
/// Caller must eventually release the returned pointer using `dealloc(ptr, len)`.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = match Layout::from_size_align(len, 16) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { std_alloc(layout) }
}

/// Frees memory previously returned by `alloc`.
///
/// # Safety
/// `ptr` and `len` must match the exact allocation from `alloc`.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 16) {
        std_dealloc(ptr, layout);
    }
}

/// Rectangular region in pixel coordinates.
#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}

/// Borrowed RGBA image view.
#[derive(Clone, Copy, Debug)]
pub struct ImageView<'a> {
    pub data: &'a [u8],
    pub w: usize,
    pub h: usize,
}

/// Core vertical seam / overlap matcher operating on RGBA byte slices.
/// Returns `(best_overlap, best_mad_x100)` where `best_mad_x100` is average RGB channel error * 100.
pub fn find_vertical_overlap_impl(
    prev: ImageView<'_>,
    curr: ImageView<'_>,
    expected_overlap: usize,
    search_radius: usize,
) -> (usize, u32) {
    let w = prev.w.min(curr.w);
    if w == 0 || prev.h == 0 || curr.h == 0 {
        return (expected_overlap, u32::MAX);
    }
    if prev.data.len() < prev.w * prev.h * 4 || curr.data.len() < curr.w * curr.h * 4 {
        return (expected_overlap, u32::MAX);
    }

    let max_overlap = prev.h.min(curr.h);
    let min_o = expected_overlap.saturating_sub(search_radius).max(16.min(max_overlap));
    let max_o = expected_overlap
        .saturating_add(search_radius)
        .min(max_overlap);

    if min_o > max_o {
        return (expected_overlap.min(max_overlap), u32::MAX);
    }

    // Sample up to 128 evenly spaced columns across the image width, avoiding extreme edges
    // where scrollbars or borders can introduce artifacts.
    let margin = (w / 40).min(16);
    let sample_start = margin;
    let sample_end = w.saturating_sub(margin).max(sample_start + 1);
    let span = sample_end - sample_start;
    let num_cols = span.min(128);
    let mut cols = Vec::with_capacity(num_cols);
    if num_cols == 1 {
        cols.push(sample_start);
    } else {
        for i in 0..num_cols {
            cols.push(sample_start + (i * (span - 1)) / (num_cols - 1));
        }
    }

    let prev_stride = prev.w * 4;
    let curr_stride = curr.w * 4;
    let prev_buf = prev.data;
    let curr_buf = curr.data;

    let mut best_overlap = expected_overlap.clamp(min_o, max_o);
    let mut best_score = u64::MAX;
    let mut best_mad_x100 = u32::MAX;

    // Coarse-to-fine row sampling: compare up to 36 evenly distributed rows per candidate overlap.
    for overlap in min_o..=max_o {
        let num_rows = overlap.min(36);
        let mut total_diff: u64 = 0;
        let mut total_samples: u64 = 0;
        let mut prev_luma_sum: i64 = 0;
        let mut prev_luma_sq_sum: i64 = 0;
        let mut aborted = false;

        for r in 0..num_rows {
            let row_offset = if num_rows == 1 {
                0
            } else {
                (r * (overlap - 1)) / (num_rows - 1)
            };
            let py = prev.h - overlap + row_offset;
            let cy = row_offset;
            let p_row = py * prev_stride;
            let c_row = cy * curr_stride;

            for &x in &cols {
                let pi = p_row + x * 4;
                let ci = c_row + x * 4;
                let pr = prev_buf[pi] as i32;
                let pg = prev_buf[pi + 1] as i32;
                let pb = prev_buf[pi + 2] as i32;
                let cr = curr_buf[ci] as i32;
                let cg = curr_buf[ci + 1] as i32;
                let cb = curr_buf[ci + 2] as i32;

                total_diff += ((pr - cr).abs() + (pg - cg).abs() + (pb - cb).abs()) as u64;
                total_samples += 3;

                let luma = (pr + pg + pb) as i64;
                prev_luma_sum += luma;
                prev_luma_sq_sum += luma * luma;
            }

            // Early exit when error already clearly worse than best match found so far.
            if total_samples > 0 && best_mad_x100 < u32::MAX {
                let current_mad_x100 = (total_diff * 100) / total_samples;
                if current_mad_x100 > (best_mad_x100 as u64) + 350 && r >= 4 {
                    aborted = true;
                    break;
                }
            }
        }

        if aborted || total_samples == 0 {
            continue;
        }

        let mad_x100 = ((total_diff * 100) / total_samples) as u32;
        // Measure contrast so flat solid backgrounds don't falsely beat true textured seams.
        let n = (total_samples / 3) as i64;
        let mean = prev_luma_sum / n.max(1);
        let variance = (prev_luma_sq_sum / n.max(1)) - mean * mean;
        let dist_penalty = overlap.abs_diff(expected_overlap) as u64 * 2;
        let flat_penalty = if variance < 16 { 450u64 } else { 0u64 };

        let score = (mad_x100 as u64) + dist_penalty + flat_penalty;
        if score < best_score {
            best_score = score;
            best_overlap = overlap;
            best_mad_x100 = mad_x100;
        }
    }

    (best_overlap, best_mad_x100)
}

/// Exported WASM seam matcher. Writes `best_mad_x100` to `out_score_ptr` if non-null.
///
/// # Safety
/// Input pointers must reference valid RGBA buffers of at least `w * h * 4` bytes.
#[no_mangle]
pub unsafe extern "C" fn find_vertical_overlap(
    prev_ptr: *const u8,
    prev_w: u32,
    prev_h: u32,
    curr_ptr: *const u8,
    curr_w: u32,
    curr_h: u32,
    expected_overlap: u32,
    search_radius: u32,
    out_score_ptr: *mut u32,
) -> i32 {
    if prev_ptr.is_null() || curr_ptr.is_null() {
        return -1;
    }
    let prev_len = (prev_w as usize).saturating_mul(prev_h as usize).saturating_mul(4);
    let curr_len = (curr_w as usize).saturating_mul(curr_h as usize).saturating_mul(4);
    let prev = slice::from_raw_parts(prev_ptr, prev_len);
    let curr = slice::from_raw_parts(curr_ptr, curr_len);

    let (overlap, mad_x100) = find_vertical_overlap_impl(
        ImageView {
            data: prev,
            w: prev_w as usize,
            h: prev_h as usize,
        },
        ImageView {
            data: curr,
            w: curr_w as usize,
            h: curr_h as usize,
        },
        expected_overlap as usize,
        search_radius as usize,
    );

    if !out_score_ptr.is_null() {
        *out_score_ptr = mad_x100;
    }
    overlap as i32
}

/// Computes normalized frame difference in basis points (0..=10000).
pub fn compute_frame_diff_bp_impl(a: &[u8], b: &[u8]) -> u32 {
    let len = a.len().min(b.len());
    let pixels = len / 4;
    if pixels == 0 {
        return 0;
    }
    let stride = (pixels / 16_384).max(1);
    let mut sum: u64 = 0;
    let mut count: u64 = 0;
    let mut p = 0;
    while p < pixels {
        let idx = p * 4;
        sum += (a[idx] as i32 - b[idx] as i32).unsigned_abs() as u64;
        sum += (a[idx + 1] as i32 - b[idx + 1] as i32).unsigned_abs() as u64;
        sum += (a[idx + 2] as i32 - b[idx + 2] as i32).unsigned_abs() as u64;
        count += 3;
        p += stride;
    }
    if count == 0 {
        0
    } else {
        ((sum * 10_000) / (count * 255)) as u32
    }
}

/// # Safety
/// Pointers must be valid for `pixel_count * 4` bytes.
#[no_mangle]
pub unsafe extern "C" fn compute_frame_diff_bp(
    a_ptr: *const u8,
    b_ptr: *const u8,
    pixel_count: u32,
) -> u32 {
    if a_ptr.is_null() || b_ptr.is_null() || pixel_count == 0 {
        return 0;
    }
    let len = (pixel_count as usize).saturating_mul(4);
    let a = slice::from_raw_parts(a_ptr, len);
    let b = slice::from_raw_parts(b_ptr, len);
    compute_frame_diff_bp_impl(a, b)
}

#[inline]
fn color_close(rgba: &[u8], idx: usize, ref_rgb: [u8; 3], tol: i32) -> bool {
    (rgba[idx] as i32 - ref_rgb[0] as i32).abs() <= tol
        && (rgba[idx + 1] as i32 - ref_rgb[1] as i32).abs() <= tol
        && (rgba[idx + 2] as i32 - ref_rgb[2] as i32).abs() <= tol
}

/// Detects tight content bounding box by trimming uniform solid margins on all four sides.
/// Returns `Some((x, y, w, h))` if a valid non-empty trimmed box is found.
pub fn detect_trim_bounds_impl(
    rgba: &[u8],
    w: usize,
    h: usize,
    tolerance: u8,
) -> Option<(u32, u32, u32, u32)> {
    if w == 0 || h == 0 || rgba.len() < w * h * 4 {
        return None;
    }
    let tol = tolerance as i32;
    let stride = w * 4;
    let top_ref = [rgba[0], rgba[1], rgba[2]];
    let bot_idx = (h - 1) * stride;
    let bot_ref = [rgba[bot_idx], rgba[bot_idx + 1], rgba[bot_idx + 2]];

    let row_uniform = |y: usize, ref_rgb: [u8; 3]| -> bool {
        let base = y * stride;
        let step = (w / 512).max(1);
        let mut x = 0;
        while x < w {
            if !color_close(rgba, base + x * 4, ref_rgb, tol) {
                return false;
            }
            x += step;
        }
        color_close(rgba, base + (w - 1) * 4, ref_rgb, tol)
    };

    let mut top = 0usize;
    while top < h && row_uniform(top, top_ref) {
        top += 1;
    }
    if top == h {
        // Entire image is uniform — don't collapse to zero.
        return None;
    }

    let mut bottom = h - 1;
    while bottom > top && row_uniform(bottom, bot_ref) {
        bottom -= 1;
    }

    let col_uniform = |x: usize, ref_rgb: [u8; 3]| -> bool {
        let step = ((bottom - top + 1) / 512).max(1);
        let mut y = top;
        while y <= bottom {
            if !color_close(rgba, y * stride + x * 4, ref_rgb, tol) {
                return false;
            }
            y += step;
        }
        color_close(rgba, bottom * stride + x * 4, ref_rgb, tol)
    };

    let left_idx = top * stride;
    let left_ref = [rgba[left_idx], rgba[left_idx + 1], rgba[left_idx + 2]];
    let right_idx = top * stride + (w - 1) * 4;
    let right_ref = [rgba[right_idx], rgba[right_idx + 1], rgba[right_idx + 2]];

    let mut left = 0usize;
    while left < w && col_uniform(left, left_ref) {
        left += 1;
    }
    let mut right = w - 1;
    while right > left && col_uniform(right, right_ref) {
        right -= 1;
    }

    let out_w = right - left + 1;
    let out_h = bottom - top + 1;
    if out_w < 8 || out_h < 8 {
        return None;
    }

    Some((left as u32, top as u32, out_w as u32, out_h as u32))
}

/// # Safety
/// `rgba_ptr` must be valid for `w * h * 4` bytes and `out_rect_ptr` for 4 `u32` elements.
#[no_mangle]
pub unsafe extern "C" fn detect_trim_bounds(
    rgba_ptr: *const u8,
    w: u32,
    h: u32,
    tolerance: u8,
    out_rect_ptr: *mut u32,
) -> u32 {
    if rgba_ptr.is_null() || out_rect_ptr.is_null() {
        return 0;
    }
    let len = (w as usize).saturating_mul(h as usize).saturating_mul(4);
    let rgba = slice::from_raw_parts(rgba_ptr, len);
    match detect_trim_bounds_impl(rgba, w as usize, h as usize, tolerance) {
        Some((rx, ry, rw, rh)) => {
            let out = slice::from_raw_parts_mut(out_rect_ptr, 4);
            out[0] = rx;
            out[1] = ry;
            out[2] = rw;
            out[3] = rh;
            if rx == 0 && ry == 0 && rw == w && rh == h {
                0
            } else {
                1
            }
        }
        None => 0,
    }
}

/// Samples perimeter pixels to estimate the dominant background color (`0xRRGGBB`).
pub fn detect_dominant_bg_impl(rgba: &[u8], w: usize, h: usize) -> u32 {
    if w == 0 || h == 0 || rgba.len() < w * h * 4 {
        return 0xFFFFFF;
    }
    let mut r_sum: u64 = 0;
    let mut g_sum: u64 = 0;
    let mut b_sum: u64 = 0;
    let mut count: u64 = 0;
    let stride = w * 4;

    let x_step = (w / 64).max(1);
    let mut x = 0;
    while x < w {
        for &y in &[0usize, h - 1] {
            let idx = y * stride + x * 4;
            r_sum += rgba[idx] as u64;
            g_sum += rgba[idx + 1] as u64;
            b_sum += rgba[idx + 2] as u64;
            count += 1;
        }
        x += x_step;
    }

    let y_step = (h / 64).max(1);
    let mut y = 0;
    while y < h {
        for &x in &[0usize, w - 1] {
            let idx = y * stride + x * 4;
            r_sum += rgba[idx] as u64;
            g_sum += rgba[idx + 1] as u64;
            b_sum += rgba[idx + 2] as u64;
            count += 1;
        }
        y += y_step;
    }

    if count == 0 {
        return 0xFFFFFF;
    }
    let r = (r_sum / count) as u32;
    let g = (g_sum / count) as u32;
    let b = (b_sum / count) as u32;
    (r << 16) | (g << 8) | b
}

/// # Safety
/// `rgba_ptr` must be valid for `w * h * 4` bytes.
#[no_mangle]
pub unsafe extern "C" fn detect_dominant_bg(rgba_ptr: *const u8, w: u32, h: u32) -> u32 {
    if rgba_ptr.is_null() {
        return 0xFFFFFF;
    }
    let len = (w as usize).saturating_mul(h as usize).saturating_mul(4);
    let rgba = slice::from_raw_parts(rgba_ptr, len);
    detect_dominant_bg_impl(rgba, w as usize, h as usize)
}

/// In-place mosaic pixelation filter for redacting sensitive UI areas.
pub fn pixelate_region_impl(
    rgba: &mut [u8],
    img_w: usize,
    img_h: usize,
    rect: Rect,
    block_size: usize,
) {
    if img_w == 0 || img_h == 0 || rgba.len() < img_w * img_h * 4 {
        return;
    }
    let x0 = rect.x.min(img_w);
    let y0 = rect.y.min(img_h);
    let x1 = rect.x.saturating_add(rect.w).min(img_w);
    let y1 = rect.y.saturating_add(rect.h).min(img_h);
    let bs = block_size.max(2);
    let stride = img_w * 4;

    let mut by = y0;
    while by < y1 {
        let be = (by + bs).min(y1);
        let mut bx = x0;
        while bx < x1 {
            let re = (bx + bs).min(x1);
            let mut r_sum: u64 = 0;
            let mut g_sum: u64 = 0;
            let mut b_sum: u64 = 0;
            let mut a_sum: u64 = 0;
            let mut count: u64 = 0;

            for py in by..be {
                let row = py * stride;
                for px in bx..re {
                    let i = row + px * 4;
                    r_sum += rgba[i] as u64;
                    g_sum += rgba[i + 1] as u64;
                    b_sum += rgba[i + 2] as u64;
                    a_sum += rgba[i + 3] as u64;
                    count += 1;
                }
            }
            let r = r_sum.checked_div(count).unwrap_or(0) as u8;
            let g = g_sum.checked_div(count).unwrap_or(0) as u8;
            let b = b_sum.checked_div(count).unwrap_or(0) as u8;
            let a = a_sum.checked_div(count).unwrap_or(255) as u8;
            for py in by..be {
                let row = py * stride;
                for px in bx..re {
                    let i = row + px * 4;
                    rgba[i] = r;
                    rgba[i + 1] = g;
                    rgba[i + 2] = b;
                    rgba[i + 3] = a;
                }
            }
            bx += bs;
        }
        by += bs;
    }
}

/// # Safety
/// `rgba_ptr` must be valid for `img_w * img_h * 4` bytes.
#[no_mangle]
pub unsafe extern "C" fn pixelate_region(
    rgba_ptr: *mut u8,
    img_w: u32,
    img_h: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    block_size: u32,
) {
    if rgba_ptr.is_null() {
        return;
    }
    let len = (img_w as usize).saturating_mul(img_h as usize).saturating_mul(4);
    let rgba = slice::from_raw_parts_mut(rgba_ptr, len);
    pixelate_region_impl(
        rgba,
        img_w as usize,
        img_h as usize,
        Rect {
            x: x as usize,
            y: y as usize,
            w: w as usize,
            h: h as usize,
        },
        block_size as usize,
    );
}

/// Fast separable sliding-window box blur (multiple passes approximate Gaussian blur).
pub fn box_blur_region_impl(
    rgba: &mut [u8],
    img_w: usize,
    img_h: usize,
    rect: Rect,
    radius: usize,
    passes: usize,
) {
    if img_w == 0 || img_h == 0 || rgba.len() < img_w * img_h * 4 {
        return;
    }
    let x0 = rect.x.min(img_w);
    let y0 = rect.y.min(img_h);
    let x1 = rect.x.saturating_add(rect.w).min(img_w);
    let y1 = rect.y.saturating_add(rect.h).min(img_h);
    if x1 <= x0 || y1 <= y0 || radius == 0 || passes == 0 {
        return;
    }

    let rw = x1 - x0;
    let rh = y1 - y0;
    let rad = radius.min(64);
    let window = (rad * 2 + 1) as u32;
    let stride = img_w * 4;

    // Extract ROI into tight contiguous buffer for cache locality.
    let mut buf = vec![0u8; rw * rh * 4];
    let mut tmp = vec![0u8; rw * rh * 4];
    for row in 0..rh {
        let src_start = (y0 + row) * stride + x0 * 4;
        let dst_start = row * rw * 4;
        buf[dst_start..dst_start + rw * 4].copy_from_slice(&rgba[src_start..src_start + rw * 4]);
    }

    let max_x = rw - 1;
    let max_y = rh - 1;

    for _ in 0..passes.min(5) {
        // Horizontal pass: buf -> tmp
        for row in 0..rh {
            let base = row * rw * 4;
            let mut r_acc: u32 = 0;
            let mut g_acc: u32 = 0;
            let mut b_acc: u32 = 0;
            let mut a_acc: u32 = 0;

            for k in 0..=rad {
                let cx = k.min(max_x);
                let i = base + cx * 4;
                r_acc += buf[i] as u32;
                g_acc += buf[i + 1] as u32;
                b_acc += buf[i + 2] as u32;
                a_acc += buf[i + 3] as u32;
            }
            // Add left clamped edge `rad` times.
            r_acc += buf[base] as u32 * rad as u32;
            g_acc += buf[base + 1] as u32 * rad as u32;
            b_acc += buf[base + 2] as u32 * rad as u32;
            a_acc += buf[base + 3] as u32 * rad as u32;

            for col in 0..rw {
                let out_i = base + col * 4;
                tmp[out_i] = (r_acc / window) as u8;
                tmp[out_i + 1] = (g_acc / window) as u8;
                tmp[out_i + 2] = (b_acc / window) as u8;
                tmp[out_i + 3] = (a_acc / window) as u8;

                let rem_x = col.saturating_sub(rad);
                let add_x = (col + rad + 1).min(max_x);
                let ri = base + rem_x * 4;
                let ai = base + add_x * 4;
                r_acc = r_acc + buf[ai] as u32 - buf[ri] as u32;
                g_acc = g_acc + buf[ai + 1] as u32 - buf[ri + 1] as u32;
                b_acc = b_acc + buf[ai + 2] as u32 - buf[ri + 2] as u32;
                a_acc = a_acc + buf[ai + 3] as u32 - buf[ri + 3] as u32;
            }
        }

        // Vertical pass: tmp -> buf
        let rstride = rw * 4;
        for col in 0..rw {
            let cx = col * 4;
            let mut r_acc: u32 = 0;
            let mut g_acc: u32 = 0;
            let mut b_acc: u32 = 0;
            let mut a_acc: u32 = 0;

            for k in 0..=rad {
                let cy = k.min(max_y);
                let i = cy * rstride + cx;
                r_acc += tmp[i] as u32;
                g_acc += tmp[i + 1] as u32;
                b_acc += tmp[i + 2] as u32;
                a_acc += tmp[i + 3] as u32;
            }
            r_acc += tmp[cx] as u32 * rad as u32;
            g_acc += tmp[cx + 1] as u32 * rad as u32;
            b_acc += tmp[cx + 2] as u32 * rad as u32;
            a_acc += tmp[cx + 3] as u32 * rad as u32;

            for row in 0..rh {
                let out_i = row * rstride + cx;
                buf[out_i] = (r_acc / window) as u8;
                buf[out_i + 1] = (g_acc / window) as u8;
                buf[out_i + 2] = (b_acc / window) as u8;
                buf[out_i + 3] = (a_acc / window) as u8;

                let rem_y = row.saturating_sub(rad);
                let add_y = (row + rad + 1).min(max_y);
                let ri = rem_y * rstride + cx;
                let ai = add_y * rstride + cx;
                r_acc = r_acc + tmp[ai] as u32 - tmp[ri] as u32;
                g_acc = g_acc + tmp[ai + 1] as u32 - tmp[ri + 1] as u32;
                b_acc = b_acc + tmp[ai + 2] as u32 - tmp[ri + 2] as u32;
                a_acc = a_acc + tmp[ai + 3] as u32 - tmp[ri + 3] as u32;
            }
        }
    }

    for row in 0..rh {
        let src_start = row * rw * 4;
        let dst_start = (y0 + row) * stride + x0 * 4;
        rgba[dst_start..dst_start + rw * 4].copy_from_slice(&buf[src_start..src_start + rw * 4]);
    }
}

/// # Safety
/// `rgba_ptr` must be valid for `img_w * img_h * 4` bytes.
#[no_mangle]
pub unsafe extern "C" fn box_blur_region(
    rgba_ptr: *mut u8,
    img_w: u32,
    img_h: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    radius: u32,
    passes: u32,
) {
    if rgba_ptr.is_null() {
        return;
    }
    let len = (img_w as usize).saturating_mul(img_h as usize).saturating_mul(4);
    let rgba = slice::from_raw_parts_mut(rgba_ptr, len);
    box_blur_region_impl(
        rgba,
        img_w as usize,
        img_h as usize,
        Rect {
            x: x as usize,
            y: y as usize,
            w: w as usize,
            h: h as usize,
        },
        radius as usize,
        passes as usize,
    );
}

/// Spotlight callout: smoothly dims all pixels outside `rect`.
pub fn dim_outside_region_impl(
    rgba: &mut [u8],
    img_w: usize,
    img_h: usize,
    rect: Rect,
    dim_percent: u8,
) {
    if img_w == 0 || img_h == 0 || rgba.len() < img_w * img_h * 4 {
        return;
    }
    let x0 = rect.x.min(img_w);
    let y0 = rect.y.min(img_h);
    let x1 = rect.x.saturating_add(rect.w).min(img_w);
    let y1 = rect.y.saturating_add(rect.h).min(img_h);
    let alpha = dim_percent.min(95) as u32;
    let inv = 100 - alpha;
    // Tint toward deep midnight slate (#090d16).
    let tr: u32 = 9 * alpha;
    let tg: u32 = 13 * alpha;
    let tb: u32 = 22 * alpha;

    for py in 0..img_h {
        let row = py * img_w * 4;
        let in_y = py >= y0 && py < y1;
        for px in 0..img_w {
            if in_y && px >= x0 && px < x1 {
                continue;
            }
            let i = row + px * 4;
            rgba[i] = ((rgba[i] as u32 * inv + tr) / 100) as u8;
            rgba[i + 1] = ((rgba[i + 1] as u32 * inv + tg) / 100) as u8;
            rgba[i + 2] = ((rgba[i + 2] as u32 * inv + tb) / 100) as u8;
        }
    }
}

/// # Safety
/// `rgba_ptr` must be valid for `img_w * img_h * 4` bytes.
#[no_mangle]
pub unsafe extern "C" fn dim_outside_region(
    rgba_ptr: *mut u8,
    img_w: u32,
    img_h: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    dim_percent: u8,
) {
    if rgba_ptr.is_null() {
        return;
    }
    let len = (img_w as usize).saturating_mul(img_h as usize).saturating_mul(4);
    let rgba = slice::from_raw_parts_mut(rgba_ptr, len);
    dim_outside_region_impl(
        rgba,
        img_w as usize,
        img_h as usize,
        Rect {
            x: x as usize,
            y: y as usize,
            w: w as usize,
            h: h as usize,
        },
        dim_percent,
    );
}

// =========================================================================
// PDF 1.4 C ABI Exports
// =========================================================================

/// # Safety
/// `title_ptr` must be valid for `title_len` bytes when non-null.
#[no_mangle]
pub unsafe extern "C" fn pdf_new(
    page_w_pt: f32,
    page_h_pt: f32,
    margin_pt: f32,
    title_ptr: *const u8,
    title_len: usize,
) -> *mut PdfBuilder {
    let title = if !title_ptr.is_null() && title_len > 0 {
        let bytes = slice::from_raw_parts(title_ptr, title_len);
        String::from_utf8_lossy(bytes).into_owned()
    } else {
        "ClickSite Capture".to_string()
    };
    Box::into_raw(Box::new(PdfBuilder::new(page_w_pt, page_h_pt, margin_pt, title)))
}

/// # Safety
/// `builder` must be a live handle returned by `pdf_new`. Byte pointers must match lengths.
#[no_mangle]
pub unsafe extern "C" fn pdf_add_jpeg(
    builder: *mut PdfBuilder,
    jpeg_ptr: *const u8,
    jpeg_len: usize,
    img_w: u32,
    img_h: u32,
    auto_fit_page: u32,
    footer_ptr: *const u8,
    footer_len: usize,
) -> u32 {
    if builder.is_null() || jpeg_ptr.is_null() || jpeg_len == 0 {
        return 0;
    }
    let pdf = &mut *builder;
    let jpeg = slice::from_raw_parts(jpeg_ptr, jpeg_len).to_vec();
    let footer = if !footer_ptr.is_null() && footer_len > 0 {
        let bytes = slice::from_raw_parts(footer_ptr, footer_len);
        String::from_utf8_lossy(bytes).into_owned()
    } else {
        String::new()
    };
    u32::from(pdf.add_jpeg(jpeg, img_w, img_h, auto_fit_page != 0, footer))
}

/// # Safety
/// `builder` must be a live handle returned by `pdf_new`.
#[no_mangle]
pub unsafe extern "C" fn pdf_finish(builder: *mut PdfBuilder) -> usize {
    if builder.is_null() {
        return 0;
    }
    (*builder).finish()
}

/// # Safety
/// `builder` must be a live handle returned by `pdf_new`.
#[no_mangle]
pub unsafe extern "C" fn pdf_data_ptr(builder: *const PdfBuilder) -> *const u8 {
    if builder.is_null() {
        return std::ptr::null();
    }
    (*builder).data().as_ptr()
}

/// # Safety
/// `builder` must be a live handle returned by `pdf_new`.
#[no_mangle]
pub unsafe extern "C" fn pdf_data_len(builder: *const PdfBuilder) -> usize {
    if builder.is_null() {
        return 0;
    }
    (*builder).data().len()
}

/// # Safety
/// `builder` must be a live handle returned by `pdf_new` and must not be freed twice.
#[no_mangle]
pub unsafe extern "C" fn pdf_free(builder: *mut PdfBuilder) {
    if !builder.is_null() {
        drop(Box::from_raw(builder));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_textured_image(w: usize, h: usize, y_offset: usize) -> Vec<u8> {
        let mut buf = vec![0u8; w * h * 4];
        for y in 0..h {
            let gy = y + y_offset;
            for x in 0..w {
                let i = (y * w + x) * 4;
                buf[i] = ((x * 3 + gy * 7) % 256) as u8;
                buf[i + 1] = ((x * 5 + gy * 11) % 256) as u8;
                buf[i + 2] = ((x * 13 + gy * 3) % 256) as u8;
                buf[i + 3] = 255;
            }
        }
        buf
    }

    #[test]
    fn finds_exact_vertical_overlap_with_drift() {
        let w = 240;
        let h = 180;
        let prev = make_textured_image(w, h, 0);
        // True overlap is 53px (curr starts at global y = 127), while expected is 40px.
        let curr = make_textured_image(w, h, 127);

        let (overlap, mad) = find_vertical_overlap_impl(
            ImageView {
                data: &prev,
                w,
                h,
            },
            ImageView {
                data: &curr,
                w,
                h,
            },
            40,
            30,
        );
        assert_eq!(overlap, 53);
        assert_eq!(mad, 0);
    }

    #[test]
    fn computes_frame_diff_accurately() {
        let a = vec![100u8; 400];
        let mut b = a.clone();
        assert_eq!(compute_frame_diff_bp_impl(&a, &b), 0);

        for px in b.as_chunks_mut::<4>().0 {
            px[0] = 255;
            px[1] = 255;
            px[2] = 255;
        }
        let diff = compute_frame_diff_bp_impl(&a, &b);
        assert!(diff > 5_900 && diff < 6_200, "unexpected diff: {}", diff);
    }

    #[test]
    fn detects_trim_bounds() {
        let w = 64;
        let h = 48;
        let mut img = vec![255u8; w * h * 4];
        for y in 8..40 {
            for x in 10..54 {
                let i = (y * w + x) * 4;
                img[i] = 30;
                img[i + 1] = 60;
                img[i + 2] = 200;
                img[i + 3] = 255;
            }
        }
        let rect = detect_trim_bounds_impl(&img, w, h, 4).expect("should detect bounds");
        assert_eq!(rect, (10, 8, 44, 32));
    }

    #[test]
    fn pixelates_and_blurs_region() {
        let w = 40;
        let h = 40;
        let mut img = make_textured_image(w, h, 0);
        let before = img.clone();
        pixelate_region_impl(
            &mut img,
            w,
            h,
            Rect {
                x: 8,
                y: 8,
                w: 16,
                h: 16,
            },
            8,
        );
        // Inside region pixels should now match within block (8,8).
        let base = (8 * w + 8) * 4;
        let inside = (12 * w + 13) * 4;
        assert_eq!(img[base..base + 3], img[inside..inside + 3]);
        // Outside region unchanged.
        assert_eq!(img[0..4], before[0..4]);

        let mut img2 = vec![0u8; w * h * 4];
        // Put a bright white dot inside the blur region on a black background.
        for px in img2.as_chunks_mut::<4>().0 {
            px[3] = 255;
        }
        let center = (16 * w + 16) * 4;
        img2[center] = 255;
        img2[center + 1] = 255;
        img2[center + 2] = 255;
        let outside_before = img2[0..4].to_vec();

        box_blur_region_impl(
            &mut img2,
            w,
            h,
            Rect {
                x: 8,
                y: 8,
                w: 16,
                h: 16,
            },
            3,
            2,
        );
        // Center intensity spreads out, neighbor becomes non-zero, outside untouched.
        assert!(img2[center] < 255 && img2[center] > 0);
        assert!(img2[(16 * w + 17) * 4] > 0);
        assert_eq!(img2[0..4].to_vec(), outside_before);
    }

    #[test]
    fn dims_outside_spotlight_preserving_focus_box() {
        let w = 20;
        let h = 20;
        let mut img = vec![200u8; w * h * 4];
        dim_outside_region_impl(
            &mut img,
            w,
            h,
            Rect {
                x: 5,
                y: 5,
                w: 8,
                h: 8,
            },
            60,
        );
        // Inside focus box preserved.
        let inner = (8 * w + 8) * 4;
        assert_eq!(img[inner], 200);
        // Outside focus box dimmed.
        assert!(img[0] < 100);
    }

    #[test]
    fn detects_dominant_bg_color() {
        let w = 16;
        let h = 16;
        let mut img = vec![0u8; w * h * 4];
        for px in img.as_chunks_mut::<4>().0 {
            px[0] = 24;
            px[1] = 32;
            px[2] = 48;
            px[3] = 255;
        }
        assert_eq!(detect_dominant_bg_impl(&img, w, h), 0x182030);
    }
}
