//! Serves a submitted app to the emulator in the review UI.
//!
//! The review page shows each simulated chat member in an `<iframe sandbox="allow-scripts ...">`
//! without allow-same-origin, so the app runs in an opaque origin: it can't read the reviewer's
//! cookies or call the review API as the reviewer. The URL carries a random capability (made when a
//! reviewer opens the submission) instead of a session, because requests from an opaque origin don't
//! send cookies. The CSP repeats the sandbox in case the URL is opened on its own, and only lets the
//! app load its own files, as in a messenger.
//!
//! Each HTML page gets the emulator's webxdc implementation (static/emulator.js) injected first; it
//! talks to the review page with postMessage, and the review page relays updates and realtime data
//! between the members.

use crate::AppState;
use crate::bundles::safe_join;
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use std::sync::Arc;

const EMULATOR: &str = include_str!("../static/emulator.js");
pub const PEERS: [(&str, &str); 4] = [
    ("alice@example.org", "Alice"),
    ("bob@example.org", "Bob"),
    ("carol@example.org", "Carol"),
    ("dave@example.org", "Dave"),
];

const CSP: &str = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; \
style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; \
connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'self' data: blob:; form-action 'none'; base-uri 'self'; \
sandbox allow-scripts allow-forms allow-modals allow-pointer-lock";

fn content_type(path: &str) -> &'static str {
    match path
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "txt" | "md" | "toml" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub fn emulator_script(peer: usize) -> String {
    let (addr, name) = PEERS[peer];
    EMULATOR
        .replace("__SELF_ADDR__", addr)
        .replace("__SELF_NAME__", name)
}

/// Put the emulator script in front of everything else on the page.
pub fn inject(html: &str, src: &str) -> String {
    let tag = format!("<script src=\"{src}\"></script>");
    let lower = html.to_ascii_lowercase();
    for anchor in ["<head>", "<head ", "<html>", "<html "] {
        if let Some(i) = lower.find(anchor) {
            let end = i + lower[i..].find('>').unwrap_or(0) + 1;
            return format!("{}{tag}{}", &html[..end], &html[end..]);
        }
    }
    format!("{tag}{html}")
}

pub async fn serve(
    State(st): State<Arc<AppState>>,
    Path((cap, peer, rel)): Path<(String, usize, String)>,
) -> Response {
    let Some(root) = st.caps.lock().unwrap().get(&cap).cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if peer >= PEERS.len() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let headers = |ct: &'static str| {
        [
            (header::CONTENT_TYPE, ct),
            (header::CONTENT_SECURITY_POLICY, CSP),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            // the frame's origin is opaque ("null"); this lets the app fetch its own files, as webxdc allows
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ]
    };
    let rel = if rel.is_empty() || rel.ends_with('/') {
        format!("{rel}index.html")
    } else {
        rel
    };
    // the app's own webxdc.js (a dev shim) is replaced by the emulator, like messengers do
    if rel == "webxdc.js" || rel == "__xdcstore/emulator.js" {
        return (
            headers("text/javascript; charset=utf-8"),
            emulator_script(peer),
        )
            .into_response();
    }
    let Some(path) = safe_join(&root, &rel) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(data) = tokio::fs::read(&path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let ct = content_type(&rel);
    if ct.starts_with("text/html") {
        let html = String::from_utf8_lossy(&data);
        let page = inject(
            &html,
            &format!("/sandbox/{cap}/{peer}/__xdcstore/emulator.js"),
        );
        return (headers(ct), page).into_response();
    }
    (headers(ct), data).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injects_first() {
        assert_eq!(
            inject("<!doctype html><html><head><title>x</title>", "e.js"),
            "<!doctype html><html><head><script src=\"e.js\"></script><title>x</title>"
        );
        assert_eq!(
            inject("<HEAD lang=en>a", "e.js"),
            "<HEAD lang=en><script src=\"e.js\"></script>a"
        );
        assert_eq!(
            inject("<p>bare", "e.js"),
            "<script src=\"e.js\"></script><p>bare"
        );
    }

    #[test]
    fn peers_get_their_identity() {
        assert!(emulator_script(1).contains("\"Bob\""));
        assert!(!emulator_script(1).contains("__SELF_NAME__"));
    }
}
