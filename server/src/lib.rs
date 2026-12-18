//! xdcstore: the one small service of the xdc store.
//!
//! Everything people *read* in the store stays static (JSON on a CDN). This service does the parts that
//! need a server: login (Fediverse, Delta Chat), star ratings, written reviews with their moderation,
//! and the review UI for app submissions (see issue #24). If it is down, browsing the store still works.

pub mod auth;
pub mod bundles;
pub mod catalog;
pub mod config;
pub mod db;
pub mod export;
pub mod forge;
pub mod limits;
pub mod login;
pub mod ratings;
pub mod review;
pub mod reviews;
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
    /// Logins in progress on another server (see login/mod.rs).
    pub logins: login::PendingLogins,
    /// The static JSON files (see export.rs).
    pub export: export::Export,
    /// The store's app ids (see catalog.rs).
    pub catalog: catalog::Catalog,
}

impl AppState {
    pub fn new(cfg: config::Config, db: db::Db, forge: Arc<dyn forge::Forge>) -> Self {
        Self {
            db,
            forge,
            caps: Default::default(),
            limits: Default::default(),
            logins: Default::default(),
            export: export::Export::new(
                cfg.export_dir.clone(),
                std::time::Duration::from_secs(cfg.export_secs),
                cfg.export_hook.clone(),
            ),
            catalog: catalog::Catalog::new(cfg.apps_source.clone()),
            cfg,
        }
    }
}

/// Rate limits, in memory only (see limits.rs).
pub struct Limits {
    /// Started logins: 20 per client and 2000 overall per 15 minutes.
    pub login_starts: limits::Limiter,
    /// App registrations on Fediverse servers we haven't seen before, per hour: 5 per client and
    /// 500 overall, and 3 per domain (so wildcard DNS under one domain can't use up the overall limit).
    pub fedi_apps: limits::Limiter,
    pub fedi_app_domains: limits::Limiter<String>,
    /// Rating changes: 200 per person (by user id, no addresses) per hour.
    pub ratings: limits::Limiter<i64>,
    /// Written reviews: 20 per person per day. Reports: 50 per person per day.
    pub reviews: limits::Limiter<i64>,
    pub reports: limits::Limiter<i64>,
    /// Anonymous app uploads: 5 per client per hour, 50 overall per day.
    pub submit_client: limits::Limiter,
    pub submit_total: limits::Limiter,
}

impl Default for Limits {
    fn default() -> Self {
        use std::time::Duration;
        Self {
            login_starts: limits::Limiter::new(20, 2000, Duration::from_secs(15 * 60)),
            fedi_apps: limits::Limiter::new(5, 500, Duration::from_secs(3600)),
            fedi_app_domains: limits::Limiter::new(3, usize::MAX, Duration::from_secs(3600)),
            ratings: limits::Limiter::new(200, usize::MAX, Duration::from_secs(3600)),
            reviews: limits::Limiter::new(20, usize::MAX, Duration::from_secs(24 * 3600)),
            reports: limits::Limiter::new(50, usize::MAX, Duration::from_secs(24 * 3600)),
            submit_client: limits::Limiter::new(5, usize::MAX, Duration::from_secs(3600)),
            submit_total: limits::Limiter::new(usize::MAX, 50, Duration::from_secs(24 * 3600)),
        }
    }
}

const REVIEW_HTML: &str = include_str!("../static/review.html");
const REVIEW_JS: &str = include_str!("../static/review.js");
const REVIEW_CSS: &str = include_str!("../static/review.css");
const LOGIN_HTML: &str = include_str!("../static/login.html");
const MODERATE_HTML: &str = include_str!("../static/moderate.html");
const MODERATE_JS: &str = include_str!("../static/moderate.js");
const ACCOUNT_HTML: &str = include_str!("../static/account.html");
const MONACO_CDN: &str = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs";

const PAGE_CSP: &str = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; \
style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; font-src 'self' data: https://cdn.jsdelivr.net; \
img-src 'self' data: blob:; frame-src 'self'; worker-src 'self' blob: data:; connect-src 'self' https://cdn.jsdelivr.net; \
frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(|| async { Redirect::to("/review") }))
        .route("/healthz", get(|| async { "ok" }))
        .route("/login", get(login_page))
        .route("/logout", post(auth::logout))
        .route("/account", get(account_page))
        .route("/auth/fediverse", get(login::fediverse::start))
        .route("/auth/fediverse/callback", get(login::fediverse::callback))
        .route("/auth/deltachat", get(login::deltachat::start))
        .route("/auth/deltachat/callback", get(login::deltachat::callback))
        .route("/review", get(review_page))
        .route(
            "/static/review.js",
            get(|| async { asset("text/javascript; charset=utf-8", REVIEW_JS) }),
        )
        .route(
            "/static/review.css",
            get(|| async { asset("text/css; charset=utf-8", REVIEW_CSS) }),
        )
        .route("/vendor/monaco/{*path}", get(monaco))
        .merge(store_api(state.clone()))
        .route("/api/submissions", get(review::list))
        .route("/api/submissions/{n}", get(review::detail))
        .route("/api/submissions/{n}/{app}/file/{*path}", get(review::file))
        .route(
            "/api/submissions/{n}/{app}/previous/{*path}",
            get(review::previous_file),
        )
        .route("/api/submissions/{n}/{app}/shot/{name}", get(review::shot))
        .route("/api/submissions/{n}/approve", post(review::approve))
        .route(
            "/api/submissions/{n}/request-changes",
            post(review::request_changes),
        )
        .route("/webhook", post(review::webhook))
        .route("/public/{*path}", get(export::serve))
        .route("/api/moderation/votes", get(ratings::votes))
        .route("/api/moderation/queue", get(reviews::queue))
        .route("/api/moderation/reviews/{id}", post(reviews::decide))
        .route("/api/moderation/users", get(reviews::users))
        .route("/api/moderation/users/{id}/role", post(reviews::set_role))
        .route("/moderate", get(moderate_page))
        .route(
            "/static/moderate.js",
            get(|| async { asset("text/javascript; charset=utf-8", MODERATE_JS) }),
        )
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

/// What the static store calls with its token: CORS for the store's origins.
fn store_api(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/me",
            get(auth::me).put(reviews::settings).options(|| async {}),
        )
        .route(
            "/api/helpful/mine",
            get(reviews::my_helpful).options(|| async {}),
        )
        .route(
            "/api/reviews/{id}/helpful",
            post(reviews::helpful).options(|| async {}),
        )
        .route("/api/logout", post(auth::store_logout).options(|| async {}))
        .route("/api/ratings/mine", get(ratings::mine).options(|| async {}))
        .route(
            "/api/ratings/{app}",
            axum::routing::put(ratings::put)
                .delete(ratings::delete)
                .options(|| async {}),
        )
        .route("/api/reviews/mine", get(reviews::mine).options(|| async {}))
        .route(
            "/api/reviews/{app}",
            axum::routing::put(reviews::put)
                .delete(reviews::delete)
                .options(|| async {}),
        )
        .route(
            "/api/reviews/{id}/report",
            post(reviews::report).options(|| async {}),
        )
        .layer(axum::middleware::from_fn_with_state(
            state,
            auth::store_cors,
        ))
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

/// The sign-in page's forms go to /auth/…, which redirects to the person's own server; CSP's
/// form-action also covers those redirects, so here it can't be limited to 'self'.
const LOGIN_CSP: &str = "default-src 'self'; style-src 'self'; img-src 'self' data:; \
frame-ancestors 'none'; base-uri 'none'";

fn page(html: String) -> Response {
    page_with(html, PAGE_CSP)
}

fn page_with(html: String, csp: &'static str) -> Response {
    (
        [
            (header::CONTENT_SECURITY_POLICY, csp),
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

#[derive(serde::Deserialize)]
struct LoginQuery {
    error: Option<String>,
    next: Option<String>,
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The sign-in page of this service (reviewers, moderators). The store has its own sign-in sheet that
/// goes straight to /auth/….
async fn login_page(State(st): State<Arc<AppState>>, Query(q): Query<LoginQuery>) -> Response {
    let next = q
        .next
        .as_deref()
        .and_then(login::local_path)
        .unwrap_or("/")
        .to_string();
    let note = q
        .error
        .map(|e| format!("<p class=\"notice bad\" role=alert>{}</p>", esc(&e)))
        .unwrap_or_default();
    let dc = if st.cfg.deltachat.is_some() {
        ""
    } else {
        " disabled title=\"Not set up on this server (XDCSTORE_DELTACHAT_URL)\""
    };
    page_with(
        LOGIN_HTML
            .replace("__NOTE__", &note)
            .replace("__NEXT__", &esc(&next))
            .replace("__DC__", dc)
            .replace("__FEDI__", if st.cfg.fediverse { "" } else { " hidden" }),
        LOGIN_CSP,
    )
}

async fn moderate_page() -> Response {
    page(MODERATE_HTML.to_string())
}

/// Where a plain user lands after signing in on this service: who they are, and the way back.
async fn account_page(user: Result<auth::SignedIn, Response>) -> Response {
    let Ok(auth::SignedIn(u)) = user else {
        return Redirect::to("/login?next=/account").into_response();
    };
    page(
        ACCOUNT_HTML
            .replace("__NAME__", &esc(&u.name))
            .replace("__HANDLE__", &esc(&auth::handle(&u.identity))),
    )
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
