//! POST /api/submit: upload an .xdc and let the service open the pull request.
//!
//! Developers who don't use GitHub (or don't want to deal with a pull request) fill in the submit page
//! and upload their .xdc. The service checks the basics, then opens a pull request through the forge
//! (on GitHub: as the store's GitHub App) that adds catalog/<id>.json with `"upload": true` and the
//! file itself as catalog/<id>.xdc. From there it is an ordinary submission: CI checks it, a reviewer
//! approves it. The full rules live in site/submit/schema.js and run in CI; this only mirrors enough of
//! them to refuse junk before it becomes a pull request.
//!
//! Off unless XDCSTORE_SUBMIT=1. Anonymous for now, so it is rate limited (see `Limits`); once
//! Fediverse and Delta Chat login exist it will require a signed-in person.

use crate::AppState;
use crate::forge::NewPullRequest;
use crate::limits::ClientIp;
use axum::Json;
use axum::extract::{Multipart, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use rand::RngCore;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// Largest .xdc accepted.
pub const MAX_XDC: usize = 20 * 1024 * 1024;
/// Request body limit: the .xdc plus the form.
pub const MAX_BODY: usize = MAX_XDC + 256 * 1024;

/// The order of fields in catalog files; keep in step with FIELD_ORDER in site/submit/schema.js.
pub const FIELD_ORDER: &[&str] = &[
    "repo",
    "forge",
    "asset",
    "xdc_url",
    "upload",
    "source_code_url",
    "version",
    "sha256",
    "name",
    "author",
    "author_url",
    "subtitle",
    "description",
    "category",
    "tags",
    "behaviour",
    "license",
    "screenshot_urls",
    "donate",
    "contact_note",
    "imported",
];

const CATEGORIES: &[&str] = &[
    "game",
    "organisation",
    "calendar",
    "office",
    "poll",
    "tool",
    "media",
    "retro",
    "dev",
];

/// Topic tags (schema.js TOPICS); a category id other than the app's own also works as a tag.
const TOPICS: &[&str] = &[
    "finance",
    "education",
    "wellbeing",
    "reading",
    "social",
    "family",
    "travel",
    "game:puzzle",
    "game:arcade",
    "game:board",
    "game:card",
    "game:word",
    "game:strategy",
];

/// Chat behaviours (schema.js BEHAVIOURS) and the ones that mean nothing is shared.
const BEHAVIOURS: &[&str] = &[
    "collaborative",
    "realtime",
    "multiplayer",
    "game:turn-based",
    "game:realtime",
    "highscore",
    "solo",
    "this-device-only",
    "live-only",
];
const SHARES_NOTHING: &[&str] = &["solo", "this-device-only"];

/// The store page: the fields a reviewer may rewrite when approving (see review::pin).
pub const LISTING: &[&str] = &[
    "name",
    "subtitle",
    "description",
    "category",
    "tags",
    "behaviour",
];

/// A catalog file as text: fields in FIELD_ORDER (unknown ones after), two-space indent, newline.
pub fn catalog_file(mut sub: Map<String, Value>) -> Vec<u8> {
    let mut out = Map::new();
    for k in FIELD_ORDER {
        if let Some(v) = sub.remove(*k) {
            out.insert((*k).into(), v);
        }
    }
    out.extend(sub);
    let mut text = serde_json::to_string_pretty(&Value::Object(out)).unwrap_or_default();
    text.push('\n');
    text.into_bytes()
}

pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    (3..=50).contains(&b.len())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        && b[0] != b'-'
        && b[b.len() - 1] != b'-'
}

fn https(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.starts_with("https://") && s.len() > 8 && !s.contains(char::is_whitespace)
    })
}

/// The server-side subset of schema.js `validate` for uploads.
pub fn validate(id: &str, sub: &Map<String, Value>) -> Vec<String> {
    let mut errs = vec![];
    if !valid_id(id) {
        errs.push("The app id must be 3 to 50 lowercase letters, digits or dashes.".into());
    }
    for k in sub.keys() {
        if !FIELD_ORDER.contains(&k.as_str()) {
            errs.push(format!("Unknown field \"{k}\"."));
        }
    }
    for k in [
        "repo", "forge", "asset", "xdc_url", "version", "sha256", "upload", "imported",
    ] {
        if sub.contains_key(k) {
            errs.push(format!("\"{k}\" is set by the service for uploads."));
        }
    }
    let text = |k: &str, max: usize, required: bool, errs: &mut Vec<String>| match sub.get(k) {
        None if required => errs.push(format!("\"{k}\" is required.")),
        None => {}
        Some(Value::String(s)) if !s.trim().is_empty() && s.chars().count() <= max => {}
        Some(_) => errs.push(format!("\"{k}\" must be a text of up to {max} characters.")),
    };
    text("name", 40, false, &mut errs);
    text("author", 60, true, &mut errs);
    text("subtitle", 60, true, &mut errs);
    text("description", 1500, true, &mut errs);
    text("license", 40, false, &mut errs);
    text("contact_note", 300, false, &mut errs);
    if !sub
        .get("category")
        .and_then(Value::as_str)
        .is_some_and(|c| CATEGORIES.contains(&c))
    {
        errs.push(format!(
            "\"category\" must be one of: {}.",
            CATEGORIES.join(", ")
        ));
    }
    for k in ["source_code_url", "donate", "author_url"] {
        if sub.get(k).is_some_and(|v| !https(v)) {
            errs.push(format!("\"{k}\" must be an https link."));
        }
    }
    for (k, max) in [("tags", 5), ("behaviour", 6), ("screenshot_urls", 5)] {
        match sub.get(k) {
            None => {}
            Some(Value::Array(a)) if a.len() <= max && a.iter().all(Value::is_string) => {
                if k == "screenshot_urls" && !a.iter().all(https) {
                    errs.push("\"screenshot_urls\" must be https links.".into());
                }
            }
            Some(_) => errs.push(format!("\"{k}\" must be a list of up to {max} texts.")),
        }
    }
    errs
}

/// The store page fields of a whole catalog file, with the same rules as schema.js `validate`.
pub fn validate_listing(sub: &Map<String, Value>) -> Vec<String> {
    let mut errs = vec![];
    for (k, max, required) in [
        ("name", 40, false),
        ("subtitle", 60, true),
        ("description", 1500, true),
    ] {
        match sub.get(k) {
            None if required => errs.push(format!("\"{k}\" is required.")),
            None => {}
            Some(Value::String(s)) if !s.trim().is_empty() && s.chars().count() <= max => {}
            Some(_) => errs.push(format!("\"{k}\" must be a text of up to {max} characters.")),
        }
    }
    let category = sub.get("category").and_then(Value::as_str).unwrap_or("");
    if !CATEGORIES.contains(&category) {
        errs.push(format!(
            "\"category\" must be one of: {}.",
            CATEGORIES.join(", ")
        ));
    }
    let list = |k: &str, max: usize, ok: &dyn Fn(&str) -> bool, errs: &mut Vec<String>| {
        let Some(v) = sub.get(k) else { return vec![] };
        let items: Option<Vec<&str>> = v
            .as_array()
            .and_then(|a| a.iter().map(Value::as_str).collect());
        match items {
            Some(items) if items.len() <= max => {
                for x in &items {
                    if !ok(x) {
                        errs.push(format!("\"{k}\": \"{x}\" is not allowed."));
                    }
                }
                let mut seen = items.clone();
                seen.sort_unstable();
                seen.dedup();
                if seen.len() != items.len() {
                    errs.push(format!("\"{k}\" lists something twice."));
                }
                items.iter().map(|s| s.to_string()).collect()
            }
            _ => {
                errs.push(format!("\"{k}\" must be a list of up to {max} texts."));
                vec![]
            }
        }
    };
    list(
        "tags",
        5,
        &|t| TOPICS.contains(&t) || (CATEGORIES.contains(&t) && t != category),
        &mut errs,
    );
    let behaviour = list("behaviour", 6, &|b| BEHAVIOURS.contains(&b), &mut errs);
    if behaviour.iter().any(|b| b == "solo")
        && behaviour
            .iter()
            .any(|b| !SHARES_NOTHING.contains(&b.as_str()))
    {
        errs.push(
            "\"solo\" means nothing is shared, so it can't go with shared or live behaviours."
                .into(),
        );
    }
    errs
}

/// The .xdc must be a zip with index.html at the top.
pub fn check_xdc(data: &[u8]) -> Result<(), String> {
    if data.len() > MAX_XDC {
        return Err(format!(
            "The .xdc is larger than {} MB.",
            MAX_XDC / 1024 / 1024
        ));
    }
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(data))
        .map_err(|_| "The file is not an .xdc (a zip archive).".to_string())?;
    if zip.by_name("index.html").is_err() {
        return Err("The .xdc has no index.html at the top level.".into());
    }
    Ok(())
}

/// Text from the submitter for a pull request description: no Markdown, HTML, links or mentions.
pub fn plain(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '@' => out.push_str("@\u{2060}"),
            c if c.is_ascii_punctuation() && c != '.' && c != ',' && c != '\'' && c != '-' => {
                out.push('\\');
                out.push(c);
            }
            c if c.is_control() && c != '\n' => {}
            c => out.push(c),
        }
    }
    out
}

fn cors(st: &AppState, headers: &HeaderMap) -> Vec<(header::HeaderName, HeaderValue)> {
    let Some(origin) = headers.get(header::ORIGIN) else {
        return vec![];
    };
    let ok = origin
        .to_str()
        .is_ok_and(|o| st.cfg.submit_origins.iter().any(|a| a == o));
    if !ok {
        return vec![(header::VARY, HeaderValue::from_static("Origin"))];
    }
    vec![
        (header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone()),
        (header::VARY, HeaderValue::from_static("Origin")),
    ]
}

fn reply(st: &AppState, headers: &HeaderMap, code: StatusCode, body: Value) -> Response {
    let mut res = (code, Json(body)).into_response();
    for (k, v) in cors(st, headers) {
        res.headers_mut().insert(k, v);
    }
    res
}

pub async fn preflight(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let mut res = StatusCode::NO_CONTENT.into_response();
    let h = res.headers_mut();
    for (k, v) in cors(&st, &headers) {
        h.insert(k, v);
    }
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("POST"),
    );
    h.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    res
}

/// Multipart form: `app_id`, `meta` (the submission as JSON, without the source fields),
/// `accept_public` ("1": the developer agreed that the submission and its review are public) and
/// `xdc` (the file).
pub async fn submit(
    State(st): State<Arc<AppState>>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    mut form: Multipart,
) -> Response {
    let fail = |code: StatusCode, msg: &str, problems: Vec<String>| {
        reply(
            &st,
            &headers,
            code,
            json!({ "error": msg, "problems": problems }),
        )
    };
    if !st.cfg.submit_enabled {
        return fail(
            StatusCode::NOT_FOUND,
            "uploads are not enabled on this server",
            vec![],
        );
    }
    if !st.limits.submit_client.take(ip) || !st.limits.submit_total.take(ip) {
        return fail(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many uploads right now. Try again later.",
            vec![],
        );
    }

    let (mut id, mut meta, mut accepted, mut xdc) = (String::new(), None, false, None);
    loop {
        let field = match form.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => return fail(StatusCode::BAD_REQUEST, &e.body_text(), vec![]),
        };
        let name = field.name().unwrap_or_default().to_string();
        let data = match field.bytes().await {
            Ok(d) => d,
            Err(e) => return fail(e.status(), &e.body_text(), vec![]),
        };
        match name.as_str() {
            "app_id" => id = String::from_utf8_lossy(&data).trim().to_string(),
            "meta" => meta = serde_json::from_slice::<Map<String, Value>>(&data).ok(),
            "accept_public" => accepted = &data[..] == b"1",
            "xdc" => xdc = Some(data),
            _ => {}
        }
    }
    let Some(mut sub) = meta else {
        return fail(
            StatusCode::BAD_REQUEST,
            "meta must be a JSON object",
            vec![],
        );
    };
    let Some(xdc) = xdc else {
        return fail(StatusCode::BAD_REQUEST, "no .xdc file", vec![]);
    };
    let mut problems = validate(&id, &sub);
    if !accepted {
        problems.push("Please agree that the submission and its review are public.".into());
    }
    if let Err(p) = check_xdc(&xdc) {
        problems.push(p);
    }
    if !problems.is_empty() {
        return fail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "the submission has problems",
            problems,
        );
    }
    match st.forge.read_file(&format!("catalog/{id}.json")).await {
        Ok(None) => {}
        Ok(Some(_)) => {
            return fail(
                StatusCode::CONFLICT,
                "An app with this id is already in the store. Pick another id, or send updates as a pull request.",
                vec![],
            );
        }
        Err(e) => {
            tracing::error!("submit: {e:#}");
            return fail(StatusCode::BAD_GATEWAY, "the forge didn't answer", vec![]);
        }
    }

    let sha = hex::encode(Sha256::digest(&xdc));
    sub.insert("upload".into(), true.into());
    sub.insert("sha256".into(), sha.clone().into());
    let name = sub["name"].as_str().unwrap_or(&id).to_string();
    let author = sub["author"].as_str().unwrap_or_default().to_string();
    let mut rnd = [0u8; 4];
    rand::thread_rng().fill_bytes(&mut rnd);
    let new = NewPullRequest {
        branch: format!("submission/{id}-{}", hex::encode(rnd)),
        title: format!("Add {}", name.replace(['\n', '\r'], " ")),
        body: format!(
            "Submitted through the store's upload page by **{}**.\n\n\
             - App id: `{id}`\n- File: `catalog/{id}.xdc`, {} bytes, sha256 `{sha}`\n\n\
             The automatic checks and the review run as for any submission. \
             The submitter agreed that the submission and its review are public.",
            plain(&author),
            xdc.len(),
        ),
        files: vec![
            (format!("catalog/{id}.json"), catalog_file(sub)),
            (format!("catalog/{id}.xdc"), xdc.to_vec()),
        ],
    };
    match st.forge.open_pull_request(new).await {
        Ok(pr) => reply(
            &st,
            &headers,
            StatusCode::CREATED,
            json!({ "number": pr.number, "url": pr.url }),
        ),
        Err(e) => {
            tracing::error!("submit: opening the pull request failed: {e:#}");
            fail(
                StatusCode::BAD_GATEWAY,
                "Opening the pull request failed. Please try again later.",
                vec![],
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub() -> Map<String, Value> {
        json!({ "name": "List", "author": "Ada", "subtitle": "A list", "description": "Shared list.", "category": "organisation" })
            .as_object()
            .unwrap()
            .clone()
    }

    #[test]
    fn validates() {
        assert!(validate("my-list", &sub()).is_empty());
        assert!(!validate("-bad", &sub()).is_empty());
        let mut s = sub();
        s.insert("repo".into(), "a/b".into());
        s.insert("category".into(), "nope".into());
        assert_eq!(validate("my-list", &s).len(), 2);
    }

    #[test]
    fn file_order() {
        let mut s = sub();
        s.insert("upload".into(), true.into());
        let text = String::from_utf8(catalog_file(s)).unwrap();
        assert!(text.starts_with("{\n  \"upload\": true,\n  \"name\": \"List\""));
        assert!(text.ends_with("}\n"));
    }

    #[test]
    fn plain_text() {
        assert_eq!(
            plain("hi @ada [x](y) <b>"),
            "hi @\u{2060}ada \\[x\\]\\(y\\) \\<b\\>"
        );
    }

    #[test]
    fn xdc_needs_index() {
        assert!(check_xdc(b"not a zip").is_err());
    }
}
