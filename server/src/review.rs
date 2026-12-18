//! The reviewer UI's API: list submissions, show one bundle, approve (merge) or request changes.

use crate::AppState;
use crate::auth::Reviewer;
use crate::bundles::{self, safe_join, valid_app_id};
use crate::forge::WebhookEvent;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

type ApiResult = Result<Response, Response>;

fn err(code: StatusCode, msg: impl ToString) -> Response {
    (code, Json(json!({ "error": msg.to_string() }))).into_response()
}
fn internal(e: anyhow::Error) -> Response {
    tracing::error!("{e:#}");
    err(StatusCode::BAD_GATEWAY, format!("{e:#}"))
}
fn read_json(p: &std::path::Path) -> Value {
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}

pub async fn list(State(st): State<Arc<AppState>>, Reviewer(_): Reviewer) -> ApiResult {
    let prs = st.forge.open_submissions().await.map_err(internal)?;
    Ok(Json(json!({ "forge": st.forge.name(), "submissions": prs })).into_response())
}

/// Everything about one pull request: its bundle, per-app reports and a sandbox link for the emulator.
pub async fn detail(
    State(st): State<Arc<AppState>>,
    Reviewer(_): Reviewer,
    Path(n): Path<u64>,
) -> ApiResult {
    let pr = st.forge.pull_request(n).await.map_err(internal)?;
    let decisions = st.db.decisions(n).map_err(internal)?;
    let Some(dir) = bundles::ensure(st.forge.as_ref(), &st.cfg.data_dir, &pr)
        .await
        .map_err(internal)?
    else {
        return Ok(
            Json(json!({ "pr": pr, "bundle": null, "decisions": decisions })).into_response(),
        );
    };
    let index = read_json(&dir.join("index.json"));
    let mut apps = vec![];
    for a in index["apps"].as_array().cloned().unwrap_or_default() {
        let Some(id) = a["id"].as_str().filter(|id| valid_app_id(id)) else {
            continue;
        };
        let app_dir = dir.join(id);
        let cap = new_cap();
        st.caps
            .lock()
            .unwrap()
            .insert(cap.clone(), app_dir.join("files"));
        apps.push(json!({
            "id": id,
            "report": read_json(&app_dir.join("report.json")),
            "ai": read_json(&app_dir.join("ai-report.json")),
            "screenshots": read_json(&app_dir.join("screenshots.json")),
            "changes": read_json(&app_dir.join("changes.json")),
            "sandbox": format!("/sandbox/{cap}"),
        }));
    }
    Ok(
        Json(json!({ "pr": pr, "bundle": index, "apps": apps, "decisions": decisions }))
            .into_response(),
    )
}

fn new_cap() -> String {
    let mut raw = [0u8; 18];
    rand::thread_rng().fill_bytes(&mut raw);
    hex::encode(raw)
}

async fn bundle_dir(
    st: &AppState,
    n: u64,
) -> Result<(crate::forge::PullRequest, std::path::PathBuf), Response> {
    let pr = st.forge.pull_request(n).await.map_err(internal)?;
    let dir = bundles::ensure(st.forge.as_ref(), &st.cfg.data_dir, &pr)
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "no review bundle for this commit yet",
            )
        })?;
    Ok((pr, dir))
}

/// A file of the unpacked app, as plain text for the code viewer. Never rendered as HTML here.
pub async fn file(
    State(st): State<Arc<AppState>>,
    Reviewer(_): Reviewer,
    Path((n, app, rel)): Path<(u64, String, String)>,
) -> ApiResult {
    text_file(&st, n, &app, "files", &rel).await
}

/// The same for the approved version of an update (previous/), for the diff view.
pub async fn previous_file(
    State(st): State<Arc<AppState>>,
    Reviewer(_): Reviewer,
    Path((n, app, rel)): Path<(u64, String, String)>,
) -> ApiResult {
    text_file(&st, n, &app, "previous", &rel).await
}

async fn text_file(st: &AppState, n: u64, app: &str, folder: &str, rel: &str) -> ApiResult {
    if !valid_app_id(app) {
        return Err(err(StatusCode::BAD_REQUEST, "bad app id"));
    }
    let (_, dir) = bundle_dir(st, n).await?;
    let p = safe_join(&dir.join(app).join(folder), rel)
        .ok_or_else(|| err(StatusCode::BAD_REQUEST, "bad path"))?;
    let data = std::fs::read(&p).map_err(|_| err(StatusCode::NOT_FOUND, "no such file"))?;
    let binary = data.iter().take(8000).any(|&b| b == 0);
    let body = if binary {
        format!("(binary file, {} bytes)", data.len()).into_bytes()
    } else {
        data
    };
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; sandbox",
            ),
        ],
        body,
    )
        .into_response())
}

pub async fn shot(
    State(st): State<Arc<AppState>>,
    Reviewer(_): Reviewer,
    Path((n, app, name)): Path<(u64, String, String)>,
) -> ApiResult {
    if !valid_app_id(&app) || name.contains('/') || name.starts_with('.') {
        return Err(err(StatusCode::BAD_REQUEST, "bad name"));
    }
    let (_, dir) = bundle_dir(&st, n).await?;
    let data = std::fs::read(dir.join(&app).join("screenshots").join(&name))
        .map_err(|_| err(StatusCode::NOT_FOUND, "no such screenshot"))?;
    Ok((
        [
            (header::CONTENT_TYPE, image_type(&name)),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        data,
    )
        .into_response())
}

/// The app's icon (icon.png or icon.jpg at the top of the .xdc), for the store page preview.
pub async fn icon(
    State(st): State<Arc<AppState>>,
    Reviewer(_): Reviewer,
    Path((n, app)): Path<(u64, String)>,
) -> ApiResult {
    if !valid_app_id(&app) {
        return Err(err(StatusCode::BAD_REQUEST, "bad app id"));
    }
    let (_, dir) = bundle_dir(&st, n).await?;
    for name in ["icon.png", "icon.jpg"] {
        if let Ok(data) = std::fs::read(dir.join(&app).join("files").join(name)) {
            return Ok((
                [
                    (header::CONTENT_TYPE, image_type(name)),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                    (
                        header::CONTENT_SECURITY_POLICY,
                        "default-src 'none'; sandbox",
                    ),
                ],
                data,
            )
                .into_response());
        }
    }
    Err(err(StatusCode::NOT_FOUND, "no icon"))
}

fn image_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default() {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/jpeg",
    }
}

#[derive(Deserialize)]
pub struct Approve {
    /// The head commit the reviewer looked at; the merge is refused if the PR moved since.
    head_sha: String,
    /// Approved screenshot files per app, in the order they should appear in the store.
    #[serde(default)]
    screenshots: BTreeMap<String, Vec<String>>,
    /// The store page as the reviewer edited it, per app: only the listing fields (see
    /// `submit::LISTING`). They replace the submitted ones in the merged catalog file.
    #[serde(default)]
    listing: BTreeMap<String, Map<String, Value>>,
    #[serde(default)]
    note: String,
}

/// Approve: merge the pull request, commit the approved screenshots, leave a comment.
pub async fn approve(
    State(st): State<Arc<AppState>>,
    Reviewer(user): Reviewer,
    Path(n): Path<u64>,
    Json(body): Json<Approve>,
) -> ApiResult {
    let (pr, dir) = bundle_dir(&st, n).await?;
    if pr.state != "open" {
        return Err(err(
            StatusCode::CONFLICT,
            format!("the pull request is {}", pr.state),
        ));
    }
    if pr.head_sha != body.head_sha {
        return Err(err(
            StatusCode::CONFLICT,
            "the pull request has new commits since you opened it; reload and review again",
        ));
    }
    // from the forge's list of changed files, not from the bundle: approving merges the whole pull
    // request, and the review UI only shows the catalog submission
    if !pr.outside_catalog.is_empty() {
        return Err(err(
            StatusCode::CONFLICT,
            outside_catalog_message(&pr.outside_catalog),
        ));
    }
    let index = read_json(&dir.join("index.json"));
    let apps: Vec<Value> = index["apps"].as_array().cloned().unwrap_or_default();
    if apps.is_empty() {
        return Err(err(
            StatusCode::CONFLICT,
            "this pull request has no app submissions",
        ));
    }
    if let Some(bad) = apps.iter().find(|a| a["ok"] != true) {
        return Err(err(
            StatusCode::CONFLICT,
            format!("the automatic checks failed for {}", bad["id"]),
        ));
    }

    // Everything that lands with the merge, collected first so a bad request changes nothing: the
    // catalog file pinned to the exact .xdc that was reviewed, and the approved screenshots.
    let mut files = vec![];
    let mut chosen = BTreeMap::new();
    let mut edited: Vec<String> = vec![];
    if let Some(id) = body
        .listing
        .keys()
        .find(|id| !apps.iter().any(|a| a["id"] == id.as_str()))
    {
        return Err(err(
            StatusCode::BAD_REQUEST,
            format!("{id} is not part of this pull request"),
        ));
    }
    for a in &apps {
        let id = a["id"].as_str().unwrap_or_default();
        if !valid_app_id(id) {
            continue;
        }
        let report = read_json(&dir.join(id).join("report.json"));
        let edits = body.listing.get(id);
        let (pinned, changed) = pin(&report, edits).map_err(|e| match e {
            PinError::NoHash => err(
                StatusCode::CONFLICT,
                format!("the review bundle has no sha256 for {id}; re-run the checks"),
            ),
            PinError::Invalid(problems) => err(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("{id}: {}", problems.join(" ")),
            ),
        })?;
        if !changed.is_empty() {
            edited.push(format!("{id} ({})", changed.join(", ")));
        }
        files.push((format!("catalog/{id}.json"), pinned));
        let known = read_json(&dir.join(id).join("screenshots.json"));
        let known: Vec<&str> = known["shots"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| s["file"].as_str())
            .collect();
        let picked = body.screenshots.get(id).cloned().unwrap_or_default();
        for (i, name) in picked.iter().enumerate() {
            if !known.contains(&name.as_str()) {
                return Err(err(
                    StatusCode::BAD_REQUEST,
                    format!("{id} has no screenshot {name}"),
                ));
            }
            let data = std::fs::read(dir.join(id).join("screenshots").join(name))
                .map_err(|e| internal(e.into()))?;
            let ext = name.rsplit('.').next().unwrap_or("jpg");
            // the store build picks up site/screenshots/<app id>/ by default
            files.push((format!("site/screenshots/{id}/{}.{ext}", i + 1), data));
        }
        chosen.insert(id.to_string(), picked);
    }

    let ids: Vec<&str> = apps.iter().filter_map(|a| a["id"].as_str()).collect();
    let what = ids.join(", ");
    land(st.forge.as_ref(), &pr, files, &what, !edited.is_empty())
        .await
        .map_err(internal)?;
    for (id, picked) in &chosen {
        st.db
            .record_decision(
                n,
                &pr.head_sha,
                id,
                user.id,
                "approve",
                &json!(picked),
                &body.note,
            )
            .map_err(internal)?;
    }
    let mut problems = vec![];
    let shots: usize = chosen.values().map(Vec::len).sum();
    let mut comment = format!(
        "Approved by {} in the store's review UI and merged, pinned to the reviewed .xdc. {shots} screenshot(s) added.",
        user.name
    );
    if !edited.is_empty() {
        comment.push_str(&format!(
            " Store page edited in the review: {}.",
            edited.join("; ")
        ));
    }
    if !body.note.trim().is_empty() {
        comment.push_str(&format!("\n\n> {}", body.note.trim().replace('\n', "\n> ")));
    }
    if let Err(e) = st.forge.comment(n, &comment).await {
        problems.push(format!("the comment failed: {e:#}"));
    }
    Ok(Json(json!({ "merged": true, "problems": problems })).into_response())
}

pub enum PinError {
    NoHash,
    Invalid(Vec<String>),
}

fn outside_catalog_message(files: &[String]) -> String {
    let mut shown = files.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
    if files.len() > 5 {
        shown.push_str(&format!(" and {} more", files.len() - 5));
    }
    format!(
        "this pull request also changes files outside catalog/ ({shown}); the review UI only approves catalog changes, so it needs a normal code review on the forge"
    )
}

/// The submission as it was reviewed, pinned to the .xdc the checks downloaded: its sha256 always,
/// and for GitHub releases the tag. The store build only ships an .xdc with that hash, so an update
/// needs a new pull request and a new review. `edits` is the store page as the reviewer rewrote it:
/// only listing fields, checked like a submission. Returns the file and the fields that changed.
pub fn pin(
    report: &Value,
    edits: Option<&Map<String, Value>>,
) -> Result<(Vec<u8>, Vec<String>), PinError> {
    let sha = report["sha256"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(PinError::NoHash)?;
    let mut sub = report["submission"]
        .as_object()
        .ok_or(PinError::NoHash)?
        .clone();
    let mut changed = vec![];
    if let Some(edits) = edits {
        let bad: Vec<String> = edits
            .keys()
            .filter(|k| !crate::submit::LISTING.contains(&k.as_str()))
            .map(|k| format!("\"{k}\" can't be edited in the review."))
            .collect();
        if !bad.is_empty() {
            return Err(PinError::Invalid(bad));
        }
        for k in crate::submit::LISTING {
            let new = edits.get(*k).filter(|v| match v {
                Value::Null => false,
                Value::String(s) => !s.trim().is_empty(),
                Value::Array(a) => !a.is_empty(),
                _ => true,
            });
            if new != sub.get(*k) && (new.is_some() || edits.contains_key(*k)) {
                changed.push((*k).to_string());
                match new {
                    Some(v) => sub.insert((*k).into(), v.clone()),
                    None => sub.remove(*k),
                };
            }
        }
        let problems = crate::submit::validate_listing(&sub);
        if !problems.is_empty() {
            return Err(PinError::Invalid(problems));
        }
    }
    sub.insert("sha256".into(), sha.into());
    if sub.contains_key("repo")
        && let Some(v) = report["version"].as_str()
    {
        sub.insert("version".into(), v.into());
    }
    Ok((crate::submit::catalog_file(sub), changed))
}

/// Put `files` on top of the reviewed commit and merge. Same-repo pull requests get the commit on
/// their own branch, so the merge shows it; forks can't be pushed to, so their reviewed commit goes
/// to a review/pr-<n> branch in the catalog repository, gets the commit there and is merged from
/// there (the forge then shows the pull request as merged, because its head is on the default branch).
async fn land(
    forge: &dyn crate::forge::Forge,
    pr: &crate::forge::PullRequest,
    files: Vec<(String, Vec<u8>)>,
    what: &str,
    edited: bool,
) -> anyhow::Result<()> {
    let n = pr.number;
    let commit_msg = if edited {
        format!("Pin {what} to the reviewed release, edit the store page, add screenshots (#{n})")
    } else {
        format!("Pin {what} to the reviewed release, add screenshots (#{n})")
    };
    let merge_msg = format!("Add {what} (#{n})");
    if pr.same_repo {
        let sha = forge
            .commit_to_branch(&pr.head_ref, &pr.head_sha, files, &commit_msg)
            .await?;
        // the forge may need a moment to see the new head
        let mut last = None;
        for wait in [0u64, 1, 2, 4] {
            tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
            match forge.merge(pr, &sha, &merge_msg).await {
                Ok(()) => return Ok(()),
                Err(e) => last = Some(e),
            }
        }
        return Err(last.unwrap());
    }
    let branch = format!("review/pr-{n}");
    forge.create_branch(&branch, &pr.head_sha).await?;
    let res = async {
        forge
            .commit_to_branch(&branch, &pr.head_sha, files, &commit_msg)
            .await?;
        forge.merge_branch(&branch, &merge_msg).await
    }
    .await;
    if let Err(e) = forge.delete_branch(&branch).await {
        tracing::warn!("could not delete {branch}: {e:#}");
    }
    res
}

#[derive(Deserialize)]
pub struct RequestChanges {
    head_sha: String,
    note: String,
}

pub async fn request_changes(
    State(st): State<Arc<AppState>>,
    Reviewer(user): Reviewer,
    Path(n): Path<u64>,
    Json(body): Json<RequestChanges>,
) -> ApiResult {
    if body.note.trim().is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "say what should change"));
    }
    let pr = st.forge.pull_request(n).await.map_err(internal)?;
    st.forge
        .comment(
            n,
            &format!(
                "Changes requested by {} in the store's review UI:\n\n{}",
                user.name,
                body.note.trim()
            ),
        )
        .await
        .map_err(internal)?;
    for f in &pr.catalog_files {
        let id = f.trim_start_matches("catalog/").trim_end_matches(".json");
        st.db
            .record_decision(
                n,
                &body.head_sha,
                id,
                user.id,
                "request_changes",
                &json!([]),
                &body.note,
            )
            .map_err(internal)?;
    }
    Ok(Json(json!({ "ok": true })).into_response())
}

/// Forge webhooks. Today they are only verified and logged; this is where "new submission"
/// notifications and re-checks go later.
pub async fn webhook(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    match st.forge.verify_webhook(&headers, &body) {
        Ok(WebhookEvent::PullRequest(n)) => {
            tracing::info!("webhook: pull request #{n} changed");
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(ev) => {
            tracing::debug!("webhook: {ev:?}");
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => {
            tracing::warn!("webhook rejected: {e:#}");
            StatusCode::UNAUTHORIZED.into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> Value {
        json!({
            "sha256": "a".repeat(64),
            "version": "v2.0",
            "submission": {
                "repo": "dev/app", "version": "v2.0", "name": "App", "subtitle": "Old one",
                "description": "Short.", "category": "tool", "imported": "xdcget"
            }
        })
    }

    #[test]
    fn pin_without_edits_keeps_the_submission() {
        let (file, changed) = pin(&report(), None).ok().unwrap();
        let v: Value = serde_json::from_slice(&file).unwrap();
        assert!(changed.is_empty());
        assert_eq!(v["subtitle"], "Old one");
        assert_eq!(v["sha256"], "a".repeat(64));
    }

    #[test]
    fn pin_applies_the_reviewers_store_page() {
        let edits = json!({ "subtitle": "Pick something together", "description": "Longer text.",
            "category": "poll", "behaviour": ["collaborative"], "tags": [] });
        let (file, changed) = pin(&report(), edits.as_object()).ok().unwrap();
        let v: Value = serde_json::from_slice(&file).unwrap();
        assert_eq!(
            changed,
            ["subtitle", "description", "category", "behaviour"]
        );
        assert_eq!(v["category"], "poll");
        assert_eq!(v["behaviour"], json!(["collaborative"]));
        assert!(v.get("tags").is_none());
        assert_eq!(v["repo"], "dev/app");
        assert_eq!(v["imported"], "xdcget");
    }

    #[test]
    fn pin_refuses_other_fields_and_bad_values() {
        let sneaky = json!({ "repo": "evil/app" });
        assert!(matches!(
            pin(&report(), sneaky.as_object()),
            Err(PinError::Invalid(_))
        ));
        let bad = json!({ "subtitle": "x".repeat(61), "behaviour": ["solo", "realtime"], "category": "nope" });
        let Err(PinError::Invalid(problems)) = pin(&report(), bad.as_object()) else {
            panic!("accepted")
        };
        assert_eq!(problems.len(), 3, "{problems:?}");
    }
}
