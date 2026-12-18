//! Sessions and who may do what.
//!
//! People sign in with Delta Chat or a Fediverse account (see `login`); nobody has a password here.
//! There are two kinds of session:
//! - a cookie on this service, for its own pages (reviewing submissions, moderating reviews);
//! - a store token, which the static store keeps in localStorage and sends as `Authorization: Bearer`
//!   to rate and review. The store is on another origin, so a cookie wouldn't reach us from there.
//!
//! Staff tools (reviewer, moderator) only accept the cookie, so a store token that leaked out of a
//! browser can rate and review but never moderate or merge.

use crate::AppState;
use crate::db::{Role, SessionKind, User};
use axum::extract::{FromRequestParts, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header, request::Parts};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use rand::RngCore;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;

const COOKIE: &str = "xs_session";
const COOKIE_TTL: i64 = 30 * 24 * 3600;
const STORE_TTL: i64 = 180 * 24 * 3600;

pub fn hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

pub fn random_token() -> String {
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    hex::encode(raw)
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    cookie(headers, COOKIE)
}

/// The value of the cookie `name`, if the request has one.
pub fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|c| {
            let (k, v) = c.trim().split_once('=')?;
            (k == name).then(|| v.to_string())
        })
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let t = v.strip_prefix("Bearer ")?.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// Start a cookie session for `user` and return the Set-Cookie header value.
pub fn start_session(state: &AppState, user: &User) -> anyhow::Result<HeaderValue> {
    let token = random_token();
    state
        .db
        .create_session(&hash(&token), user.id, SessionKind::Cookie, COOKIE_TTL)?;
    let secure = if state.cfg.secure_cookies() {
        "; Secure"
    } else {
        ""
    };
    Ok(HeaderValue::from_str(&format!(
        "{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={COOKIE_TTL}{secure}"
    ))?)
}

/// Start a store session and return its token. Only the hash is stored.
pub fn start_store_session(state: &AppState, user: &User) -> anyhow::Result<String> {
    let token = random_token();
    state
        .db
        .create_session(&hash(&token), user.id, SessionKind::Store, STORE_TTL)?;
    Ok(token)
}

/// A signed-in person, by store token or by cookie. Anonymous requests get 401.
pub struct SignedIn(pub User);

impl FromRequestParts<Arc<AppState>> for SignedIn {
    type Rejection = Response;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let found = if let Some(t) = bearer_token(&parts.headers) {
            state.db.session_user(&hash(&t), SessionKind::Store)
        } else if let Some(t) = cookie_token(&parts.headers) {
            // state-changing requests with the cookie need the header a cross-site form can't send
            if parts.method != Method::GET && !has_csrf_header(&parts.headers) {
                return Err((StatusCode::FORBIDDEN, "missing x-xdcstore header").into_response());
            }
            state.db.session_user(&hash(&t), SessionKind::Cookie)
        } else {
            Ok(None)
        };
        match found {
            Ok(Some(u)) => Ok(SignedIn(u)),
            _ => Err((
                StatusCode::UNAUTHORIZED,
                axum::Json(json!({ "error": "sign in first" })),
            )
                .into_response()),
        }
    }
}

fn has_csrf_header(h: &HeaderMap) -> bool {
    h.get("x-xdcstore").is_some_and(|v| v == "1")
}

/// Someone with a staff role, signed in on this service's own pages (cookie only).
/// Every state-changing request must also carry the `x-xdcstore: 1` header, which a cross-site form
/// can't set, as a second guard next to the SameSite cookie.
async fn staff(parts: &Parts, state: &AppState, ok: fn(Role) -> bool) -> Result<User, Response> {
    let token =
        cookie_token(&parts.headers).ok_or_else(|| StatusCode::UNAUTHORIZED.into_response())?;
    let u = match state.db.session_user(&hash(&token), SessionKind::Cookie) {
        Ok(Some(u)) => u,
        _ => return Err(StatusCode::UNAUTHORIZED.into_response()),
    };
    if !ok(u.role) {
        return Err((StatusCode::FORBIDDEN, "not allowed for your role").into_response());
    }
    if parts.method != Method::GET && !has_csrf_header(&parts.headers) {
        return Err((StatusCode::FORBIDDEN, "missing x-xdcstore header").into_response());
    }
    Ok(u)
}

/// Reviews app submissions (and can do everything a moderator can).
pub struct Reviewer(pub User);
/// Moderates written reviews. Reviewers count as moderators too.
pub struct Moderator(pub User);

impl FromRequestParts<Arc<AppState>> for Reviewer {
    type Rejection = Response;
    async fn from_request_parts(p: &mut Parts, s: &Arc<AppState>) -> Result<Self, Response> {
        staff(p, s, |r| r == Role::Reviewer).await.map(Reviewer)
    }
}

impl FromRequestParts<Arc<AppState>> for Moderator {
    type Rejection = Response;
    async fn from_request_parts(p: &mut Parts, s: &Arc<AppState>) -> Result<Self, Response> {
        staff(p, s, |r| matches!(r, Role::Moderator | Role::Reviewer))
            .await
            .map(Moderator)
    }
}

/// POST /logout: ends the cookie session of this service's pages.
pub async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(t) = cookie_token(&headers) {
        let _ = state.db.delete_session(&hash(&t));
    }
    let gone = format!("{COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    ([(header::SET_COOKIE, gone)], Redirect::to("/login")).into_response()
}

/// POST /api/logout with the store token: forget that token.
pub async fn store_logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(t) = bearer_token(&headers) {
        let _ = state.db.delete_session(&hash(&t));
    }
    StatusCode::NO_CONTENT.into_response()
}

/// GET /api/me: who is signed in. The store shows the name and the handle.
pub async fn me(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
) -> axum::Json<serde_json::Value> {
    axum::Json(json!({
        "show_handle": st.db.show_handle(u.id).unwrap_or(false),
        "id": u.id,
        "name": u.name,
        "handle": handle(&u.identity),
        "identity": u.identity,
        "instance": u.instance,
        "role": u.role,
    }))
}

/// The handle next to someone's name: `@name@instance` for the Fediverse. Delta Chat has no handle,
/// only a display name (the key fingerprint is never shown), so it is empty there.
pub fn handle(identity: &str) -> String {
    match identity.split_once(':') {
        Some(("fedi", h)) => h.to_string(),
        _ => String::new(),
    }
}

/// CORS for the store's API calls (rating, reviewing): only the origins in XDCSTORE_STORE_ORIGINS,
/// no cookies (the store sends its token in a header).
pub async fn store_cors(State(st): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|o| o.to_str().ok())
        .filter(|o| st.cfg.store_origins.iter().any(|a| a == o))
        .and_then(|o| HeaderValue::from_str(o).ok());
    let preflight = req.method() == Method::OPTIONS;
    let mut res = if preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = res.headers_mut();
    h.append(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(o) = origin {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, o);
        if preflight {
            h.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, PUT, DELETE"),
            );
            h.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("authorization, content-type"),
            );
            h.insert(
                header::ACCESS_CONTROL_MAX_AGE,
                HeaderValue::from_static("600"),
            );
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles() {
        assert_eq!(handle("fedi:@ann@social.example"), "@ann@social.example");
        assert_eq!(handle("dc:ABCDEF0123"), "");
    }
}
