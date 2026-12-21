//! Zero-dependency pure-Rust build CLI for ClickSite.
//! Generates supersampled monochrome PNG icons, SVG favicon, builds the WASM engine,
//! assembles `dist/`, and packages `clicksite-extension.zip` with exact CRC32 checksums.

use std::env;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

const CRC32_TABLE: [u32; 256] = make_crc32_table();

const fn make_crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut j = 0;
        while j < 8 {
            if crc & 1 != 0 {
                crc = 0xEDB8_8320 ^ (crc >> 1);
            } else {
                crc >>= 1;
            }
            j += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &b in data {
        crc = CRC32_TABLE[((crc ^ b as u32) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &b in data {
        s1 = (s1 + b as u32) % 65_521;
        s2 = (s2 + s1) % 65_521;
    }
    (s2 << 16) | s1
}

/// Wraps raw scanlines inside a valid RFC 1950 zlib stream using uncompressed DEFLATE blocks.
/// Keeps the builder 100% dependency-free while remaining small for extension icons.
fn zlib_store(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len() + 64);
    out.push(0x78); // CMF: Deflate, 32K window
    out.push(0x01); // FLG: FCHECK valid, no dict, fastest

    let mut pos = 0usize;
    if raw.is_empty() {
        out.extend_from_slice(&[0x01, 0x00, 0x00, 0xFF, 0xFF]);
    } else {
        while pos < raw.len() {
            let chunk_len = (raw.len() - pos).min(65_535);
            let is_final = pos + chunk_len >= raw.len();
            out.push(u8::from(is_final));
            let len = chunk_len as u16;
            let nlen = !len;
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&nlen.to_le_bytes());
            out.extend_from_slice(&raw[pos..pos + chunk_len]);
            pos += chunk_len;
        }
    }

    out.extend_from_slice(&adler32(raw).to_be_bytes());
    out
}

fn write_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(data);
    let mut crc_buf = Vec::with_capacity(4 + data.len());
    crc_buf.extend_from_slice(tag);
    crc_buf.extend_from_slice(data);
    out.extend_from_slice(&crc32(&crc_buf).to_be_bytes());
}

fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    let stride = (width * 4) as usize;
    let mut raw = Vec::with_capacity(height as usize * (stride + 1));
    for y in 0..height as usize {
        raw.push(0); // Filter None
        raw.extend_from_slice(&rgba[y * stride..(y + 1) * stride]);
    }
    let idat = zlib_store(&raw);

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA

    let mut out = Vec::with_capacity(idat.len() + 64);
    out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    write_png_chunk(&mut out, b"IHDR", &ihdr);
    write_png_chunk(&mut out, b"IDAT", &idat);
    write_png_chunk(&mut out, b"IEND", &[]);
    out
}

fn rounded_rect_sdf(px: f64, py: f64, cx: f64, cy: f64, hw: f64, hh: f64, r: f64) -> f64 {
    let dx = (px - cx).abs() - (hw - r);
    let dy = (py - cy).abs() - (hh - r);
    let outside = dx.max(0.0).hypot(dy.max(0.0));
    let inside = dx.max(dy).min(0.0);
    outside + inside - r
}

/// Renders a crisp obsidian black & white aperture-frame icon with supersampled anti-aliasing.
fn render_icon(size: u32) -> Vec<u8> {
    let ss = if size <= 48 { 4u32 } else { 2u32 };
    let samples = (ss * ss) as f64;
    let mut buf = vec![0u8; (size * size * 4) as usize];

    for y in 0..size {
        for x in 0..size {
            let mut r_acc = 0.0f64;
            let mut g_acc = 0.0f64;
            let mut b_acc = 0.0f64;
            let mut a_acc = 0.0f64;

            for sy in 0..ss {
                for sx in 0..ss {
                    let u = (x as f64 + (sx as f64 + 0.5) / ss as f64) / size as f64;
                    let v = (y as f64 + (sy as f64 + 0.5) / ss as f64) / size as f64;

                    let bg_d = rounded_rect_sdf(u, v, 0.5, 0.5, 0.46, 0.46, 0.23);
                    if bg_d > 0.0 {
                        continue;
                    }

                    // Crisp monochrome obsidian body with subtle studio bezel rim
                    let rim = bg_d.abs() < 0.022;
                    let mut c = if rim { 58.0 } else { 10.0 };
                    c = (c + (1.0 - v * 2.0).max(0.0) * 14.0).min(255.0);

                    // Clean viewfinder corner brackets + centered shutter mark
                    let stroke = if size >= 32 { 0.070 } else { 0.088 };
                    let outer_d = rounded_rect_sdf(u, v, 0.5, 0.5, 0.28, 0.28, 0.09);
                    let in_ring = outer_d.abs() < stroke * 0.52;
                    let in_gap = (u - 0.5).abs() < 0.115 || (v - 0.5).abs() < 0.115;
                    let center_d = rounded_rect_sdf(u, v, 0.5, 0.5, 0.118, 0.118, 0.042);

                    if (in_ring && !in_gap) || center_d <= 0.0 {
                        c = 255.0;
                    }

                    r_acc += c;
                    g_acc += c;
                    b_acc += c;
                    a_acc += 255.0;
                }
            }

            let i = ((y * size + x) * 4) as usize;
            if a_acc > 0.0 {
                buf[i] = (r_acc / a_acc * 255.0).round() as u8;
                buf[i + 1] = (g_acc / a_acc * 255.0).round() as u8;
                buf[i + 2] = (b_acc / a_acc * 255.0).round() as u8;
                buf[i + 3] = (a_acc / samples).round() as u8;
            }
        }
    }

    encode_png(size, size, &buf)
}

fn generate_icons(root: &Path) -> io::Result<()> {
    let dir = root.join("icons");
    fs::create_dir_all(&dir)?;

    for size in [16u32, 32, 48, 128] {
        let png = render_icon(size);
        let path = dir.join(format!("icon{size}.png"));
        fs::write(&path, png)?;
        println!("  icon  {}", path.strip_prefix(root).unwrap_or(&path).display());
    }

    // Crisp monochrome vector favicon for browser tabs
    let favicon_svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect x="2" y="2" width="60" height="60" rx="15" fill="#0A0A0A" stroke="#2E2E2E" stroke-width="2"/>
  <path d="M16 25V20a4 4 0 0 1 4-4h5M39 16h5a4 4 0 0 1 4 4v5M48 39v5a4 4 0 0 1-4 4h-5M25 48h-5a4 4 0 0 1-4-4v-5" stroke="#FFFFFF" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="24" y="24" width="16" height="16" rx="4.5" fill="#FFFFFF"/>
</svg>
"##;
    let svg_path = dir.join("favicon.svg");
    fs::write(&svg_path, favicon_svg)?;
    println!("  icon  {}", svg_path.strip_prefix(root).unwrap_or(&svg_path).display());
    Ok(())
}

fn copy_dir_all(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn build_extension(root: &Path, debug: bool) -> io::Result<()> {
    if !root.join("icons").join("icon128.png").exists()
        || !root.join("icons").join("favicon.svg").exists()
    {
        generate_icons(root)?;
    }

    println!("→ Compiling Rust/WASM engine ({})...", if debug { "debug" } else { "release" });
    let mut cmd = Command::new("cargo");
    cmd.current_dir(root)
        .args(["build", "-p", "clicksite-engine", "--target", "wasm32-unknown-unknown"]);
    if !debug {
        cmd.arg("--release");
    }
    let status = cmd.status()?;
    if !status.success() {
        return Err(io::Error::other("cargo wasm build failed"));
    }

    let profile = if debug { "debug" } else { "release" };
    let wasm_src = root
        .join("target")
        .join("wasm32-unknown-unknown")
        .join(profile)
        .join("clicksite_engine.wasm");
    if !wasm_src.exists() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("missing compiled wasm at {}", wasm_src.display()),
        ));
    }

    let dist = root.join("dist");
    if dist.exists() {
        fs::remove_dir_all(&dist)?;
    }
    fs::create_dir_all(dist.join("wasm"))?;

    fs::copy(root.join("manifest.json"), dist.join("manifest.json"))?;
    copy_dir_all(&root.join("icons"), &dist.join("icons"))?;
    copy_dir_all(&root.join("src"), &dist.join("src"))?;
    fs::copy(&wasm_src, dist.join("wasm").join("clicksite_engine.wasm"))?;

    let wasm_size = fs::metadata(dist.join("wasm").join("clicksite_engine.wasm"))?.len();
    println!("✓ Built dist/ (clicksite_engine.wasm: {:.1} KB)", wasm_size as f64 / 1024.0);
    Ok(())
}

fn collect_files(base: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> io::Result<()> {
    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let p = entry.path();
        if p.is_dir() {
            collect_files(base, &p, out)?;
        } else {
            let rel = p
                .strip_prefix(base)
                .map_err(io::Error::other)?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, p));
        }
    }
    Ok(())
}

/// Pure-Rust ZIP writer (STORE method, exact CRC-32, universally readable by Chrome & OS unzip).
fn write_zip_from_dir(src_dir: &Path, zip_path: &Path) -> io::Result<usize> {
    let mut files = Vec::new();
    collect_files(src_dir, src_dir, &mut files)?;

    let mut out = File::create(zip_path)?;
    let mut central: Vec<u8> = Vec::new();
    let mut offset: u32 = 0;

    for (name, path) in &files {
        let data = fs::read(path)?;
        let crc = crc32(&data);
        let size = data.len() as u32;
        let name_bytes = name.as_bytes();
        let name_len = name_bytes.len() as u16;

        // Local file header
        let mut lh = Vec::with_capacity(30 + name_bytes.len());
        lh.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        lh.extend_from_slice(&20u16.to_le_bytes()); // version needed
        lh.extend_from_slice(&0u16.to_le_bytes()); // flags
        lh.extend_from_slice(&0u16.to_le_bytes()); // method: STORE
        lh.extend_from_slice(&0u16.to_le_bytes()); // mod time
        lh.extend_from_slice(&0x5521u16.to_le_bytes()); // mod date
        lh.extend_from_slice(&crc.to_le_bytes());
        lh.extend_from_slice(&size.to_le_bytes());
        lh.extend_from_slice(&size.to_le_bytes());
        lh.extend_from_slice(&name_len.to_le_bytes());
        lh.extend_from_slice(&0u16.to_le_bytes()); // extra len
        lh.extend_from_slice(name_bytes);
        out.write_all(&lh)?;
        out.write_all(&data)?;

        // Central directory header
        central.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0u16.to_le_bytes()); // flags
        central.extend_from_slice(&0u16.to_le_bytes()); // method: STORE
        central.extend_from_slice(&0u16.to_le_bytes()); // mod time
        central.extend_from_slice(&0x5521u16.to_le_bytes()); // mod date
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&name_len.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra len
        central.extend_from_slice(&0u16.to_le_bytes()); // comment len
        central.extend_from_slice(&0u16.to_le_bytes()); // disk number
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attr
        central.extend_from_slice(&0u32.to_le_bytes()); // external attr
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);

        offset = offset.wrapping_add(lh.len() as u32 + size);
    }

    let cd_size = central.len() as u32;
    let cd_offset = offset;
    out.write_all(&central)?;

    // End of central directory record
    let count = files.len() as u16;
    out.write_all(&0x0605_4B50u32.to_le_bytes())?;
    out.write_all(&0u16.to_le_bytes())?; // disk
    out.write_all(&0u16.to_le_bytes())?; // cd disk
    out.write_all(&count.to_le_bytes())?;
    out.write_all(&count.to_le_bytes())?;
    out.write_all(&cd_size.to_le_bytes())?;
    out.write_all(&cd_offset.to_le_bytes())?;
    out.write_all(&0u16.to_le_bytes())?; // comment len
    out.flush()?;

    Ok(files.len())
}

fn find_repo_root() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| env::current_dir().expect("cwd"))
}

fn main() -> io::Result<()> {
    let root = find_repo_root();
    let args: Vec<String> = env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("all");
    let debug = args.iter().any(|a| a == "--debug");

    match cmd {
        "icons" => generate_icons(&root)?,
        "build" => build_extension(&root, debug)?,
        "package" => {
            build_extension(&root, debug)?;
            let zip_path = root.join("clicksite-extension.zip");
            let count = write_zip_from_dir(&root.join("dist"), &zip_path)?;
            let kb = fs::metadata(&zip_path)?.len() as f64 / 1024.0;
            println!("✓ Packaged {} ({count} files, {kb:.1} KB)", zip_path.display());
        }
        "all" => {
            generate_icons(&root)?;
            build_extension(&root, debug)?;
            let zip_path = root.join("clicksite-extension.zip");
            let count = write_zip_from_dir(&root.join("dist"), &zip_path)?;
            let kb = fs::metadata(&zip_path)?.len() as f64 / 1024.0;
            println!("✓ Packaged {} ({count} files, {kb:.1} KB)", zip_path.display());
        }
        other => {
            eprintln!("Unknown command '{other}'. Use: icons | build | package | all [--debug]");
            std::process::exit(2);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_has_valid_signature_and_chunks() {
        let png = render_icon(32);
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(png.windows(4).any(|w| w == b"IHDR"));
        assert!(png.windows(4).any(|w| w == b"IDAT"));
        assert!(png.ends_with(b"IEND\xAE\x42\x60\x82"));
    }

    #[test]
    fn crc32_matches_standard_vector() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }
}
