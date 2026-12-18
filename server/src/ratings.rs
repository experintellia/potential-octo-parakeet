//! Star ratings: one per account per app, 1 to 5. The store reads the averages from the static
//! export (`export.rs`), so reading never needs this service; only rating does.

use crate::AppState;
use crate::auth::{Moderator, SignedIn};
use crate::catalog::Known;
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

pub fn err(code: StatusCode, msg: impl ToString) -> Response {
    (code, Json(json!({ "error": msg.to_string() }))).into_response()
}

/// App ids as the catalog uses them: lowercase letters, digits and dashes.
pub fn valid_app_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !id.starts_with('-')
}

#[derive(Deserialize)]
pub struct Rate {
    stars: u8,
}

/// PUT /api/ratings/{app} {"stars": 1..5}
pub async fn put(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
    Path(app): Path<String>,
    Json(r): Json<Rate>,
) -> Response {
    if !valid_app_id(&app) {
        return err(StatusCode::BAD_REQUEST, "unknown app");
    }
    if !(1..=5).contains(&r.stars) {
        return err(StatusCode::UNPROCESSABLE_ENTITY, "stars must be 1 to 5");
    }
    match st.catalog.knows(&app).await {
        Known::Yes | Known::NoList => {}
        Known::No => return err(StatusCode::NOT_FOUND, "unknown app"),
        Known::Unavailable => {
            return err(
                StatusCode::SERVICE_UNAVAILABLE,
                "Rating is not available right now. Try again in a while.",
            );
        }
    }
    if let Some(r) = too_many(&st, u.id) {
        return r;
    }
    match st.db.rate(&u, &app, r.stars) {
        Ok(()) => {
            st.export.dirty();
            Json(json!({ "app": app, "stars": r.stars })).into_response()
        }
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// DELETE /api/ratings/{app}
pub async fn delete(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
    Path(app): Path<String>,
) -> Response {
    // no catalog check: a rating of an app that left the store can still be taken back
    if !valid_app_id(&app) {
        return err(StatusCode::BAD_REQUEST, "unknown app");
    }
    if let Some(r) = too_many(&st, u.id) {
        return r;
    }
    match st.db.unrate(u.id, &app) {
        Ok(deleted) => {
            if deleted {
                st.export.dirty();
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// Counts one rating change; the error response when there were too many.
fn too_many(st: &AppState, user_id: i64) -> Option<Response> {
    (!st.limits.ratings.take(Some(user_id))).then(|| {
        err(
            StatusCode::TOO_MANY_REQUESTS,
            "That's a lot of ratings. Try again in a while.",
        )
    })
}

/// GET /api/ratings/mine: {"md-docs": 5, …}
pub async fn mine(State(st): State<Arc<AppState>>, SignedIn(u): SignedIn) -> Response {
    match st.db.my_ratings(u.id) {
        Ok(r) => Json(serde_json::Map::from_iter(
            r.into_iter().map(|(a, s)| (a, json!(s))),
        ))
        .into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// GET /api/moderation/votes: the newest votes with what was known about each account.
pub async fn votes(State(st): State<Arc<AppState>>, Moderator(_): Moderator) -> Response {
    match st.db.recent_votes(500) {
        Ok(v) => Json(json!({ "votes": v })).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_ids() {
        assert!(valid_app_id("md-docs"));
        for bad in ["", "-x", "A", "a/b", "a.b", "../x", &"a".repeat(65)] {
            assert!(!valid_app_id(bad), "{bad}");
        }
    }
}
