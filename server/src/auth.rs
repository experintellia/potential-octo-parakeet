//! Sessions and the temporary reviewer login.
//!
//! The real logins (Fediverse and Delta Chat, identity only, no passwords) come next; they will create
//! users through `Db::upsert_user` and sessions through `start_session`, so nothing else changes. Until
//! then a reviewer signs in with XDCSTORE_REVIEWER_TOKEN.

use crate::AppState;
use crate::db::{Role, User};
use crate::limits::ClientIp;
use axum::Form;
use axum::extract::{FromRequestParts, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts};
use axum::response::{IntoResponse, Redirect, Response};
use rand::RngCore;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::Arc;

const COOKIE: &str = "xs_session";
const TTL: i64 = 30 * 24 * 3600;

fn hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|c| {
            let (k, v) = c.trim().split_once('=')?;
            (k == COOKIE).then(|| v.to_string())
        })
}

/// Start a session for `user` and return the Set-Cookie header value.
pub fn start_session(state: &AppState, user: &User) -> anyhow::Result<HeaderValue> {
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    let token = hex::encode(raw);
    state.db.create_session(&hash(&token), user.id, TTL)?;
    let secure = if state.cfg.secure_cookies() {
        "; Secure"
    } else {
        ""
    };
    Ok(HeaderValue::from_str(&format!(
        "{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={TTL}{secure}"
    ))?)
}

/// A signed-in person. Handlers that take this reject anonymous requests with 401.
pub struct SignedIn(pub User);

/// A signed-in reviewer. Every state-changing request must also carry the `x-xdcstore: 1` header,
/// which a cross-site form can't set, as a second guard next to the SameSite cookie.
pub struct Reviewer(pub User);

impl FromRequestParts<Arc<AppState>> for SignedIn {
    type Rejection = Response;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let token =
            cookie_token(&parts.headers).ok_or_else(|| StatusCode::UNAUTHORIZED.into_response())?;
        match state.db.session_user(&hash(&token)) {
            Ok(Some(u)) => Ok(SignedIn(u)),
            _ => Err(StatusCode::UNAUTHORIZED.into_response()),
        }
    }
}

impl FromRequestParts<Arc<AppState>> for Reviewer {
    type Rejection = Response;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let SignedIn(u) = SignedIn::from_request_parts(parts, state).await?;
        if u.role != Role::Reviewer {
            return Err((StatusCode::FORBIDDEN, "reviewers only").into_response());
        }
        if parts.method != axum::http::Method::GET
            && parts.headers.get("x-xdcstore").is_none_or(|v| v != "1")
        {
            return Err((StatusCode::FORBIDDEN, "missing x-xdcstore header").into_response());
        }
        Ok(Reviewer(u))
    }
}

#[derive(Deserialize)]
pub struct TokenLogin {
    token: String,
}

/// POST /login with the reviewer token (temporary, see module docs).
/// Failed attempts are rate limited per client (see `Limits`); brute force is kept out by the token's
/// length (the server warns at startup about a short one).
pub async fn login(
    State(state): State<Arc<AppState>>,
    ClientIp(ip): ClientIp,
    Form(f): Form<TokenLogin>,
) -> Response {
    let Some(expected) = state.cfg.reviewer_token.as_deref() else {
        return (
            StatusCode::FORBIDDEN,
            "reviewer login is not configured (XDCSTORE_REVIEWER_TOKEN)",
        )
            .into_response();
    };
    // clients without a known address share one budget instead of escaping the per-client limit
    let ip = ip.or(Some(std::net::IpAddr::from([0u8, 0, 0, 0])));
    if !state.limits.login_failures.allowed(ip) {
        tracing::warn!("login rate limit hit");
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "900")],
            "Too many failed sign-ins. Try again in 15 minutes.",
        )
            .into_response();
    }
    // compare hashes so the comparison time doesn't depend on how much of the token matched
    if hash(f.token.trim()) != hash(expected) {
        state.limits.login_failures.record(ip);
        return Redirect::to("/login?failed=1").into_response();
    }
    let user = match state
        .db
        .upsert_user("token:reviewer", "Reviewer", Role::Reviewer)
    {
        Ok(u) => u,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    match start_session(&state, &user) {
        Ok(cookie) => ([(header::SET_COOKIE, cookie)], Redirect::to("/review")).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(t) = cookie_token(&headers) {
        let _ = state.db.delete_session(&hash(&t));
    }
    let gone = format!("{COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    ([(header::SET_COOKIE, gone)], Redirect::to("/login")).into_response()
}

pub async fn me(SignedIn(u): SignedIn) -> axum::Json<User> {
    axum::Json(u)
}
