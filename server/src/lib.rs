//! xdcstore: the one small service of the xdc store.
//!
//! Everything people *read* in the store stays static (JSON on a CDN). This service does the parts that
//! need a server: today the review UI for app submissions; next login (Fediverse, Delta Chat), star
//! ratings and moderated text reviews (see issue #24). If it is down, browsing the store still works.

pub mod auth;
pub mod bundles;
pub mod config;
pub mod db;
pub mod forge;
pub mod limits;
pub mod review;
pub mod sandbox;
pub mod submit;

use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub struct AppState {
    pub cfg: config::Config,
    pub db: db::Db,
    pub forge: Arc<dyn forge::Forge>,
    /// Sandbox capabilities: random token -> unpacked app folder (see sandbox.rs).
    pub caps: Mutex<HashMap<String, PathBuf>>,
    pub limits: Limits,
}

/// Rate limits, in memory only (see limits.rs).
pub struct Limits {
    /// Failed reviewer logins: 10 per client per 15 minutes. No overall cap: it would let anyone lock
    /// the reviewers out, and the token is long and random (docs/SERVER.md), so per-client limits are
    /// enough. Clients whose address isn't known share one budget.
    pub login_failures: limits::Limiter,
    /// Anonymous app uploads: 5 per client per hour, 50 overall per day.
    pub submit_client: limits::Limiter,
    pub submit_total: limits::Limiter,
}

impl Default for Limits {
    fn default() -> Self {
        use std::time::Duration;
        Self {
            login_failures: limits::Limiter::new(10, usize::MAX, Duration::from_secs(15 * 60)),
            submit_client: limits::Limiter::new(5, usize::MAX, Duration::from_secs(3600)),
            submit_total: limits::Limiter::new(usize::MAX, 50, Duration::from_secs(24 * 3600)),
        }
    }
}

const REVIEW_HTML: &str = include_str!("../static/review.html");
const REVIEW_JS: &str = include_str!("../static/review.js");
const REVIEW_CSS: &str = include_str!("../static/review.css");
/// The submission rules, shared with the submit page and CI: the store page editor validates with them.
const SCHEMA_JS: &str = include_str!("../../site/submit/schema.js");
const LOGIN_HTML: &str = include_str!("../static/login.html");
const MONACO_CDN: &str = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs";

const PAGE_CSP: &str = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; \
style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; font-src 'self' data: https://cdn.jsdelivr.net; \
img-src 'self' data: blob:; frame-src 'self'; worker-src 'self' blob: data:; connect-src 'self' https://cdn.jsdelivr.net; \
frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(|| async { Redirect::to("/review") }))
        .route("/healthz", get(|| async { "ok" }))
        .route("/login", get(login_page).post(auth::login))
        .route("/logout", post(auth::logout))
        .route("/review", get(review_page))
        .route(
            "/static/review.js",
            get(|| async { asset("text/javascript; charset=utf-8", REVIEW_JS) }),
        )
        .route(
            "/static/review.css",
            get(|| async { asset("text/css; charset=utf-8", REVIEW_CSS) }),
        )
        .route(
            "/static/schema.js",
            get(|| async { asset("text/javascript; charset=utf-8", SCHEMA_JS) }),
        )
        .route("/vendor/monaco/{*path}", get(monaco))
        .route("/api/me", get(auth::me))
        .route("/api/submissions", get(review::list))
        .route("/api/submissions/{n}", get(review::detail))
        .route("/api/submissions/{n}/{app}/file/{*path}", get(review::file))
        .route(
            "/api/submissions/{n}/{app}/previous/{*path}",
            get(review::previous_file),
        )
        .route("/api/submissions/{n}/{app}/shot/{name}", get(review::shot))
        .route("/api/submissions/{n}/{app}/icon", get(review::icon))
        .route("/api/submissions/{n}/approve", post(review::approve))
        .route(
            "/api/submissions/{n}/request-changes",
            post(review::request_changes),
        )
        .route("/webhook", post(review::webhook))
        .route(
            "/api/submit",
            post(submit::submit)
                .options(submit::preflight)
                .layer(axum::extract::DefaultBodyLimit::max(submit::MAX_BODY)),
        )
        .route(
            "/sandbox/{cap}/{peer}/",
            get(|s, Path((c, p)): Path<(String, usize)>| {
                sandbox::serve(s, Path((c, p, String::new())))
            }),
        )
        .route("/sandbox/{cap}/{peer}/{*path}", get(sandbox::serve))
        .with_state(state)
}

fn asset(ct: &'static str, body: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, ct),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        body,
    )
        .into_response()
}

fn page(html: String) -> Response {
    (
        [
            (header::CONTENT_SECURITY_POLICY, PAGE_CSP),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "same-origin"),
        ],
        Html(html),
    )
        .into_response()
}

async fn review_page(State(st): State<Arc<AppState>>) -> Response {
    let monaco = if st.cfg.monaco_dir.is_some() {
        "/vendor/monaco/vs"
    } else {
        MONACO_CDN
    };
    page(REVIEW_HTML.replace("__MONACO__", monaco))
}

async fn login_page(
    State(st): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let note = if st.cfg.reviewer_token.is_none() {
        "<p class=warn>Reviewer login is not set up on this server (XDCSTORE_REVIEWER_TOKEN).</p>"
    } else if q.contains_key("failed") {
        "<p class=warn>That token didn't work.</p>"
    } else {
        ""
    };
    page(LOGIN_HTML.replace("__NOTE__", note))
}

/// The Monaco editor from XDCSTORE_MONACO_DIR (the package's min/ folder), for instances without CDN.
async fn monaco(State(st): State<Arc<AppState>>, Path(rel): Path<String>) -> Response {
    let Some(dir) = st.cfg.monaco_dir.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(p) = bundles::safe_join(dir, &rel) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let ct = match p.extension().and_then(|e| e.to_str()) {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("ttf") => "font/ttf",
        _ => "application/octet-stream",
    };
    match tokio::fs::read(&p).await {
        Ok(d) => (
            [
                (header::CONTENT_TYPE, ct),
                (header::CACHE_CONTROL, "max-age=86400"),
            ],
            d,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
