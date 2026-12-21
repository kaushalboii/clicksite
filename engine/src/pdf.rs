//! Minimal, zero-dependency PDF 1.4 writer that embeds raw JPEG streams (`/DCTDecode`).
//! Produces compact, standards-compliant multi-page PDF documents with exact byte-offset xref tables.

struct PdfPage {
    jpeg_data: Vec<u8>,
    img_w: u32,
    img_h: u32,
    page_w_pt: f32,
    page_h_pt: f32,
    draw_x: f32,
    draw_y: f32,
    draw_w: f32,
    draw_h: f32,
    footer: String,
}

pub struct PdfBuilder {
    default_page_w: f32,
    default_page_h: f32,
    margin_pt: f32,
    title: String,
    creator: String,
    pages: Vec<PdfPage>,
    output: Vec<u8>,
}

fn sanitize_pdf_ascii(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '(' => out.push_str("\\("),
            ')' => out.push_str("\\)"),
            '\r' | '\n' | '\t' => out.push(' '),
            c if c.is_ascii() && (c as u32) >= 32 && (c as u32) <= 126 => out.push(c),
            c => {
                // Map common typography glyphs gracefully to ASCII.
                match c {
                    '\u{2013}' | '\u{2014}' => out.push('-'),
                    '\u{2018}' | '\u{2019}' => out.push('\''),
                    '\u{201C}' | '\u{201D}' => out.push('"'),
                    '\u{2026}' => out.push_str("..."),
                    '\u{00B7}' | '\u{2022}' => out.push('*'),
                    _ => out.push('?'),
                }
            }
        }
    }
    out
}

impl PdfBuilder {
    pub fn new(page_w_pt: f32, page_h_pt: f32, margin_pt: f32, title: String) -> Self {
        Self {
            default_page_w: page_w_pt.max(72.0),
            default_page_h: page_h_pt.max(72.0),
            margin_pt: margin_pt.max(0.0),
            title,
            creator: "ClickSite (Rust/WASM PDF Engine)".to_string(),
            pages: Vec::new(),
            output: Vec::new(),
        }
    }

    pub fn add_jpeg(
        &mut self,
        jpeg_data: Vec<u8>,
        img_w: u32,
        img_h: u32,
        auto_fit_page: bool,
        footer: String,
    ) -> bool {
        if jpeg_data.len() < 4 || jpeg_data[0] != 0xFF || jpeg_data[1] != 0xD8 {
            return false;
        }
        if img_w == 0 || img_h == 0 {
            return false;
        }

        let footer_reserve = if footer.trim().is_empty() { 0.0 } else { 18.0 };
        let margin = self.margin_pt;

        let (page_w, page_h, draw_x, draw_y, draw_w, draw_h) = if auto_fit_page {
            // 1 PDF point = 1/72 inch. Scale wide pages sensibly (72 pt per 96 css-px style).
            let scale = if self.default_page_w > 0.0 {
                (self.default_page_w - margin * 2.0).max(72.0) / img_w as f32
            } else {
                0.75
            };
            let dw = img_w as f32 * scale;
            let dh = img_h as f32 * scale;
            let pw = dw + margin * 2.0;
            let ph = dh + margin * 2.0 + footer_reserve;
            (pw, ph, margin, margin + footer_reserve, dw, dh)
        } else {
            let pw = self.default_page_w;
            let ph = self.default_page_h;
            let avail_w = (pw - margin * 2.0).max(36.0);
            let avail_h = (ph - margin * 2.0 - footer_reserve).max(36.0);
            let scale = (avail_w / img_w as f32).min(avail_h / img_h as f32);
            let dw = img_w as f32 * scale;
            let dh = img_h as f32 * scale;
            let dx = margin + (avail_w - dw) * 0.5;
            // Anchor image neatly to the top of the page.
            let dy = ph - margin - dh;
            (pw, ph, dx, dy, dw, dh)
        };

        self.pages.push(PdfPage {
            jpeg_data,
            img_w,
            img_h,
            page_w_pt: page_w,
            page_h_pt: page_h,
            draw_x,
            draw_y,
            draw_w,
            draw_h,
            footer,
        });
        true
    }

    pub fn finish(&mut self) -> usize {
        self.output.clear();
        if self.pages.is_empty() {
            return 0;
        }

        // Reserve estimate to minimize reallocations.
        let estimated_jpeg: usize = self.pages.iter().map(|p| p.jpeg_data.len()).sum();
        self.output.reserve(estimated_jpeg + self.pages.len() * 512 + 1024);

        // PDF Header with binary marker comment.
        self.output.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

        // Object numbering plan:
        // 1 = Catalog
        // 2 = Pages
        // 3 = Helvetica Font
        // 4 = Info
        // For page i (0-based):
        //   page_obj    = 5 + i * 3
        //   img_obj     = 6 + i * 3
        //   content_obj = 7 + i * 3
        let page_count = self.pages.len();
        let total_objs = 4 + page_count * 3;
        let mut offsets = vec![0usize; total_objs + 1];

        // 1: Catalog
        offsets[1] = self.output.len();
        self.output
            .extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

        // 2: Pages
        offsets[2] = self.output.len();
        let mut kids = String::with_capacity(page_count * 10);
        for i in 0..page_count {
            if i > 0 {
                kids.push(' ');
            }
            kids.push_str(&(5 + i * 3).to_string());
            kids.push_str(" 0 R");
        }
        let pages_dict = format!(
            "2 0 obj\n<< /Type /Pages /Count {} /Kids [{}] >>\nendobj\n",
            page_count, kids
        );
        self.output.extend_from_slice(pages_dict.as_bytes());

        // 3: Standard Type1 Font (/Helvetica) for crisp optional footers.
        offsets[3] = self.output.len();
        self.output.extend_from_slice(
            b"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        );

        // 4: Info dictionary
        offsets[4] = self.output.len();
        let info_dict = format!(
            "4 0 obj\n<< /Title ({}) /Creator ({}) /Producer ({}) >>\nendobj\n",
            sanitize_pdf_ascii(&self.title),
            sanitize_pdf_ascii(&self.creator),
            sanitize_pdf_ascii(&self.creator)
        );
        self.output.extend_from_slice(info_dict.as_bytes());

        // Page objects, Image XObjects, Content streams.
        for (i, page) in self.pages.iter().enumerate() {
            let page_id = 5 + i * 3;
            let img_id = 6 + i * 3;
            let content_id = 7 + i * 3;

            let mut stream = String::with_capacity(192);
            stream.push_str(&format!(
                "q\n{:.3} 0 0 {:.3} {:.3} {:.3} cm\n/Im{} Do\nQ\n",
                page.draw_w, page.draw_h, page.draw_x, page.draw_y, i,
            ));

            if !page.footer.trim().is_empty() {
                let fy = (self.margin_pt * 0.45).max(8.0);
                let fx = self.margin_pt.max(14.0);
                let page_label = format!("{}  |  Page {} of {}", page.footer.trim(), i + 1, page_count);
                stream.push_str(&format!(
                    "q\n0.38 0.42 0.49 rg\nBT\n/F1 7.5 Tf\n{:.2} {:.2} Td\n({}) Tj\nET\nQ\n",
                    fx,
                    fy,
                    sanitize_pdf_ascii(&page_label)
                ));
            }

            // Page object
            offsets[page_id] = self.output.len();
            let page_obj = format!(
                "{} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.3} {:.3}] /Resources << /XObject << /Im{} {} 0 R >> /Font << /F1 3 0 R >> >> /Contents {} 0 R >>\nendobj\n",
                page_id, page.page_w_pt, page.page_h_pt, i, img_id, content_id
            );
            self.output.extend_from_slice(page_obj.as_bytes());

            // Image XObject (DCTDecode raw JPEG)
            offsets[img_id] = self.output.len();
            let img_header = format!(
                "{} 0 obj\n<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
                img_id,
                page.img_w,
                page.img_h,
                page.jpeg_data.len()
            );
            self.output.extend_from_slice(img_header.as_bytes());
            self.output.extend_from_slice(&page.jpeg_data);
            self.output.extend_from_slice(b"\nendstream\nendobj\n");

            // Content stream
            offsets[content_id] = self.output.len();
            let content_obj = format!(
                "{} 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
                content_id,
                stream.len(),
                stream
            );
            self.output.extend_from_slice(content_obj.as_bytes());
        }

        // Cross-reference table
        let xref_offset = self.output.len();
        self.output
            .extend_from_slice(format!("xref\n0 {}\n", total_objs + 1).as_bytes());
        self.output.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets.iter().take(total_objs + 1).skip(1) {
            self.output
                .extend_from_slice(format!("{:010} 00000 n \n", offset).as_bytes());
        }

        let trailer = format!(
            "trailer\n<< /Size {} /Root 1 0 R /Info 4 0 R >>\nstartxref\n{}\n%%EOF\n",
            total_objs + 1,
            xref_offset
        );
        self.output.extend_from_slice(trailer.as_bytes());
        self.output.len()
    }

    pub fn data(&self) -> &[u8] {
        &self.output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_fake_jpeg() -> Vec<u8> {
        vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0xFF, 0xD9]
    }

    #[test]
    fn generates_valid_pdf_structure() {
        let mut pdf = PdfBuilder::new(595.28, 841.89, 24.0, "Test (Report)".to_string());
        assert!(pdf.add_jpeg(
            minimal_fake_jpeg(),
            1200,
            1600,
            false,
            "https://example.com".to_string()
        ));
        assert!(pdf.add_jpeg(minimal_fake_jpeg(), 1200, 800, false, String::new()));

        let len = pdf.finish();
        assert!(len > 500);
        let bytes = pdf.data();
        assert!(bytes.starts_with(b"%PDF-1.4\n"));
        assert!(bytes.ends_with(b"%%EOF\n"));

        let text = String::from_utf8_lossy(bytes);
        assert!(text.contains("/Count 2"));
        assert!(text.contains("/Filter /DCTDecode"));
        assert!(text.contains("Test \\(Report\\)"));
        assert!(text.contains("Page 1 of 2"));
        assert!(text.contains("xref\n0 11\n"));
    }

    #[test]
    fn rejects_invalid_jpeg_header() {
        let mut pdf = PdfBuilder::new(595.28, 841.89, 20.0, "Bad".to_string());
        assert!(!pdf.add_jpeg(vec![0x00, 0x01, 0x02, 0x03], 100, 100, false, String::new()));
        assert_eq!(pdf.finish(), 0);
    }

    #[test]
    fn supports_auto_fit_tall_page() {
        let mut pdf = PdfBuilder::new(612.0, 0.0, 12.0, "Tall".to_string());
        assert!(pdf.add_jpeg(minimal_fake_jpeg(), 1200, 3600, true, String::new()));
        let len = pdf.finish();
        assert!(len > 300);
        let text = String::from_utf8_lossy(pdf.data());
        assert!(text.contains("/Count 1"));
    }
}
