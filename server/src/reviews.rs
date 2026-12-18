//! Written reviews and their moderation.
//!
//! Someone who rated an app can write a review of it. It is published (in the static export) only
//! after a moderator approved it; editing sends it back to the queue. Readers can report a published
//! review, which puts it in front of a moderator again. Moderators see the account's server, age, post
//! count and review history next to each review.

use crate::AppState;
use crate::auth::{Moderator, Reviewer, SignedIn};
use crate::db::{Moderated, Queue, REJECT_REASONS, REPORT_REASONS, Role, clean_text};
use crate::ratings::{err, valid_app_id};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

pub const MAX_BODY: usize = 2000;

#[derive(Deserialize)]
pub struct Write {
    stars: u8,
    body: String,
}

/// PUT /api/reviews/{app} {"stars", "body"}: the rating and the review together.
pub async fn put(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
    Path(app): Path<String>,
    Json(w): Json<Write>,
) -> Response {
    if !valid_app_id(&app) {
        return err(StatusCode::BAD_REQUEST, "unknown app");
    }
    if !(1..=5).contains(&w.stars) {
        return err(StatusCode::UNPROCESSABLE_ENTITY, "Pick 1 to 5 stars.");
    }
    let body = clean_text(&w.body, MAX_BODY);
    if body.chars().count() < 3 {
        return err(StatusCode::UNPROCESSABLE_ENTITY, "Write a few words.");
    }
    if !st.limits.reviews.take(Some(u.id)) {
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "That's a lot of reviews today. Try again tomorrow.",
        );
    }
    let saved = st
        .db
        .rate(&u, &app, w.stars)
        .and_then(|()| st.db.save_review(u.id, &app, &body));
    match saved {
        Ok(id) => {
            st.export.dirty(); // the rating changed, and an edited review leaves the store until approved
            Json(json!({ "id": id, "status": "pending" })).into_response()
        }
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// DELETE /api/reviews/{app}: delete your review (your rating stays).
pub async fn delete(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
    Path(app): Path<String>,
) -> Response {
    match st.db.delete_review(u.id, &app) {
        Ok(_) => {
            st.export.dirty();
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// GET /api/reviews/mine: your reviews with their moderation status.
pub async fn mine(State(st): State<Arc<AppState>>, SignedIn(u): SignedIn) -> Response {
    match st.db.my_reviews(u.id) {
        Ok(r) => Json(json!({ "reviews": r })).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub struct Report {
    reason: String,
}

/// POST /api/reviews/{id}/report {"reason"}
pub async fn report(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
    Path(id): Path<i64>,
    Json(r): Json<Report>,
) -> Response {
    if !REPORT_REASONS.contains(&r.reason.as_str()) {
        return err(StatusCode::UNPROCESSABLE_ENTITY, "unknown reason");
    }
    if !st.limits.reports.take(Some(u.id)) {
        return err(StatusCode::TOO_MANY_REQUESTS, "Too many reports today.");
    }
    match st.db.report(id, u.id, &r.reason) {
        Ok(true) => Json(json!({ "reported": true })).into_response(),
        Ok(false) => err(StatusCode::NOT_FOUND, "no such review"),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// POST /api/reviews/{id}/helpful {"on": bool}
#[derive(Deserialize)]
pub struct Helpful {
    on: bool,
}

pub async fn helpful(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
    Path(id): Path<i64>,
    Json(h): Json<Helpful>,
) -> Response {
    if !st.limits.ratings.take(Some(u.id)) {
        return err(StatusCode::TOO_MANY_REQUESTS, "Try again in a while.");
    }
    match st.db.set_helpful(id, u.id, h.on) {
        Ok(true) => {
            st.export.dirty();
            Json(json!({ "id": id, "helpful": h.on })).into_response()
        }
        Ok(false) => err(StatusCode::NOT_FOUND, "no such review"),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// GET /api/helpful/mine: ids of the reviews you found helpful.
pub async fn my_helpful(State(st): State<Arc<AppState>>, SignedIn(u): SignedIn) -> Response {
    match st.db.my_helpful(u.id) {
        Ok(ids) => Json(json!({ "reviews": ids })).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub struct Settings {
    show_handle: bool,
}

/// PUT /api/me {"show_handle": bool}: show your Fediverse handle next to your published reviews.
pub async fn settings(
    State(st): State<Arc<AppState>>,
    SignedIn(u): SignedIn,
    Json(s): Json<Settings>,
) -> Response {
    match st.db.set_show_handle(u.id, s.show_handle) {
        Ok(()) => {
            st.export.dirty();
            Json(json!({ "show_handle": s.show_handle })).into_response()
        }
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

// ---------- moderation (cookie sessions on this service only, see auth.rs) ----------

#[derive(Deserialize)]
pub struct QueueQuery {
    #[serde(default)]
    status: String,
    /// How many reviews (at most 200). 0 for just the counts.
    limit: Option<i64>,
}

/// GET /api/moderation/queue?status=waiting|reported|decided[&limit=n]
pub async fn queue(
    State(st): State<Arc<AppState>>,
    Moderator(_): Moderator,
    Query(q): Query<QueueQuery>,
) -> Response {
    let which = match q.status.as_str() {
        "reported" => Queue::Reported,
        "decided" => Queue::Decided,
        _ => Queue::Waiting,
    };
    let list = match q.limit.unwrap_or(200).clamp(0, 200) {
        0 => Ok(vec![]),
        n => st.db.queue(which, n),
    };
    let counts = st.db.queue_counts();
    match (list, counts) {
        (Ok(l), Ok((waiting, reported))) => Json(json!({
            "reviews": l, "counts": { "waiting": waiting, "reported": reported },
            "reasons": REJECT_REASONS, "store": st.cfg.store_origins.first(),
        }))
        .into_response(),
        (Err(e), _) | (_, Err(e)) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub struct Decide {
    /// "approve", "reject", or "reopen" (undo your last decision on it)
    action: String,
    /// The review's updated_at as the moderator saw it. If the author edited it since, nothing happens.
    updated_at: i64,
    reason: Option<String>,
    note: Option<String>,
}

/// POST /api/moderation/reviews/{id} {"action", "updated_at", "reason"?, "note"?}
pub async fn decide(
    State(st): State<Arc<AppState>>,
    Moderator(m): Moderator,
    Path(id): Path<i64>,
    Json(d): Json<Decide>,
) -> Response {
    let approve = match d.action.as_str() {
        "approve" => true,
        "reject" => false,
        "reopen" => {
            let done = st.db.reopen(id, m.id, d.updated_at);
            return decided(&st, id, &d.action, &m.identity, done);
        }
        _ => {
            return err(
                StatusCode::UNPROCESSABLE_ENTITY,
                "action must be approve, reject or reopen",
            );
        }
    };
    let reason = if approve {
        None
    } else {
        match d.reason.as_deref() {
            Some(r) if REJECT_REASONS.contains(&r) => Some(r),
            _ => return err(StatusCode::UNPROCESSABLE_ENTITY, "pick a reason"),
        }
    };
    let note = d
        .note
        .as_deref()
        .map(|n| clean_text(n, 500))
        .filter(|n| !n.is_empty());
    let done = st
        .db
        .moderate(id, m.id, d.updated_at, approve, reason, note.as_deref());
    decided(&st, id, &d.action, &m.identity, done)
}

fn decided(
    st: &AppState,
    id: i64,
    action: &str,
    by: &str,
    done: anyhow::Result<Moderated>,
) -> Response {
    match done {
        Ok(Moderated::Done(status)) => {
            st.export.dirty();
            tracing::info!("review {id} {action} by {by}");
            Json(json!({ "id": id, "status": status })).into_response()
        }
        Ok(Moderated::NotFound) => err(StatusCode::NOT_FOUND, "no such review"),
        Ok(Moderated::Changed) => err(
            StatusCode::CONFLICT,
            "This review changed since you opened it. Reload to see it as it is now.",
        ),
        Ok(Moderated::Own) => err(
            StatusCode::FORBIDDEN,
            "That's your own review. Another moderator decides on it.",
        ),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub struct UsersQuery {
    #[serde(default)]
    q: String,
}

/// GET /api/moderation/users?q=…: people with a role, or a search. Reviewers only.
pub async fn users(
    State(st): State<Arc<AppState>>,
    Reviewer(_): Reviewer,
    Query(q): Query<UsersQuery>,
) -> Response {
    match st.db.users(q.q.trim(), 50) {
        Ok(u) => Json(json!({ "users": u })).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub struct SetRole {
    role: String,
}

/// POST /api/moderation/users/{id}/role {"role": "user"|"moderator"|"reviewer"}. Reviewers only, and
/// not for themselves (so nobody locks the last reviewer out by accident).
pub async fn set_role(
    State(st): State<Arc<AppState>>,
    Reviewer(r): Reviewer,
    Path(id): Path<i64>,
    Json(s): Json<SetRole>,
) -> Response {
    if id == r.id {
        return err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "You can't change your own role.",
        );
    }
    let role = match s.role.as_str() {
        "user" => Role::User,
        "moderator" => Role::Moderator,
        "reviewer" => Role::Reviewer,
        _ => return err(StatusCode::UNPROCESSABLE_ENTITY, "unknown role"),
    };
    match st.db.set_role(id, role) {
        Ok(true) => {
            tracing::info!("user {id} is now {} (by {})", role.as_str(), r.identity);
            // The server's configuration (XDCSTORE_REVIEWERS / XDCSTORE_MODERATORS) gives its role back
            // at every sign-in; say so instead of pretending the change sticks.
            let configured = st
                .db
                .user(id)
                .ok()
                .flatten()
                .and_then(|u| st.cfg.configured_role(&u.identity))
                .filter(|c| *c != role);
            Json(json!({ "id": id, "role": role, "configured_role": configured })).into_response()
        }
        Ok(false) => err(StatusCode::NOT_FOUND, "no such person"),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}
