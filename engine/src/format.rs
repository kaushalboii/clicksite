//! Pure-Rust domain extraction and filename template helpers.
//! Keeps formatting logic deterministic and fully unit-testable in Rust.

pub fn sanitize_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last_dash = false;
    for ch in input.chars() {
        let forbidden = matches!(
            ch,
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\0'..='\x1f'
        );
        if forbidden || ch.is_whitespace() || ch == '-' {
            if !last_dash && !out.is_empty() {
                out.push('-');
                last_dash = true;
            }
        } else {
            out.push(ch);
            last_dash = false;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

pub fn extract_domain(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return "page".to_string();
    }
    let after_scheme = match trimmed.split_once("://") {
        Some((_, rest)) => rest,
        None => return "page".to_string(),
    };
    let host_port = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host = host_port
        .rsplit('@')
        .next()
        .unwrap_or(host_port)
        .split(':')
        .next()
        .unwrap_or("");
    let host = host.strip_prefix("www.").unwrap_or(host);
    if host.is_empty() {
        "page".to_string()
    } else {
        host.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_filename_segments() {
        assert_eq!(
            sanitize_path_segment("ClickSite: Fast / v1?"),
            "ClickSite-Fast-v1"
        );
        assert_eq!(sanitize_path_segment("  hello---world  "), "hello-world");
    }

    #[test]
    fn extracts_clean_domains() {
        assert_eq!(
            extract_domain("https://www.github.com/kaushalboii/clicksite"),
            "github.com"
        );
        assert_eq!(extract_domain("http://localhost:3000/app"), "localhost");
        assert_eq!(extract_domain("chrome://newtab/"), "newtab");
        assert_eq!(extract_domain("not-a-url"), "page");
    }
}
