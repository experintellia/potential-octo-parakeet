//! Access to the code forge that holds the store's catalog.
//!
//! The catalog lives in a Git repository and every app submission is a pull request. Everything the
//! service needs from the forge goes through the [`Forge`] trait below.
//!
//! **This is an interface on purpose.** Only the GitHub adapter ([`github::GitHub`], a GitHub App) and a
//! local adapter for development and tests ([`local::Local`]) exist today, but the store is meant to be
//! self-hostable on other forges too. To support Forgejo/Gitea (with a bot token), GitLab or anything
//! else, implement this trait in a new module and pick it in `config.rs`; nothing else in the service
//! knows which forge it talks to. Adapters may also extend the trait with new operations when a forge
//! can do more; give new methods a default implementation so existing adapters keep compiling.

pub mod github;
pub mod local;

use anyhow::Result;
use async_trait::async_trait;
use axum::http::HeaderMap;
use serde::Serialize;
use std::path::PathBuf;

/// An open (or just merged) pull request, as far as the store cares.
#[derive(Clone, Debug, Serialize)]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub author: String,
    /// Commit the pull request currently points at. Reviews and merges are pinned to it, so a push
    /// after the review can't sneak unreviewed changes in.
    pub head_sha: String,
    pub url: String,
    pub state: String,
    /// Branch the pull request comes from.
    pub head_ref: String,
    /// True when that branch is in the catalog repository itself (opened by the submission service or
    /// someone with write access), false for forks. The store can only push to its own branches.
    pub same_repo: bool,
    /// Changed files under catalog/ (submissions), as forge paths.
    pub catalog_files: Vec<String>,
    /// Changed files that are not directly in catalog/ (including the old path of a renamed file),
    /// from the forge's own list of the pull request's changes, never from the review bundle. A pull
    /// request with any of these can't be approved in the review UI.
    pub outside_catalog: Vec<String>,
}

/// What CI produced for a pull request (scripts/review/run.mjs): either a zip to unpack or a
/// directory that already holds index.json and one folder per app.
pub enum Bundle {
    Zip(Vec<u8>),
    Dir(PathBuf),
}

/// A new pull request the store opens itself (for the submit UI once people can log in).
pub struct NewPullRequest {
    pub branch: String,
    pub title: String,
    pub body: String,
    pub files: Vec<(String, Vec<u8>)>,
}

/// What a verified webhook told us.
#[derive(Debug, PartialEq)]
pub enum WebhookEvent {
    /// A pull request was opened, pushed to, closed or merged.
    PullRequest(u64),
    /// A CI run finished; its review bundle may be ready now.
    ChecksFinished,
    Ping,
    Other(String),
}

#[async_trait]
pub trait Forge: Send + Sync {
    /// Short name for logs and the UI, e.g. "github".
    fn name(&self) -> &'static str;

    /// Open pull requests that add or change files under catalog/.
    async fn open_submissions(&self) -> Result<Vec<PullRequest>>;

    async fn pull_request(&self, number: u64) -> Result<PullRequest>;

    /// The review bundle CI made for exactly this head commit, or None if it isn't there (yet).
    async fn review_bundle(&self, pr: &PullRequest) -> Result<Option<Bundle>>;

    /// Open a pull request from a new branch in the catalog repository.
    async fn open_pull_request(&self, new: NewPullRequest) -> Result<PullRequest>;

    /// Change the title and/or description of a pull request.
    async fn update_pull_request(
        &self,
        number: u64,
        title: Option<&str>,
        body: Option<&str>,
    ) -> Result<()>;

    async fn comment(&self, number: u64, body: &str) -> Result<()>;

    /// Merge the pull request, but only if its head is still `head_sha`.
    async fn merge(&self, pr: &PullRequest, head_sha: &str, message: &str) -> Result<()>;

    /// One commit with `files` on top of `branch`, which must still be at `parent`. Returns the new sha.
    async fn commit_to_branch(
        &self,
        branch: &str,
        parent: &str,
        files: Vec<(String, Vec<u8>)>,
        message: &str,
    ) -> Result<String>;

    /// Create `branch` in the catalog repository at `sha` (which may be a fork's commit of a pull request).
    async fn create_branch(&self, branch: &str, sha: &str) -> Result<()>;

    async fn delete_branch(&self, branch: &str) -> Result<()>;

    /// Merge `branch` into the default branch with a merge commit. Pull requests whose head commit is
    /// now on the default branch count as merged.
    async fn merge_branch(&self, branch: &str, message: &str) -> Result<()>;

    /// A file on the default branch, or None if there is none.
    async fn read_file(&self, path: &str) -> Result<Option<Vec<u8>>>;

    /// Check a webhook's signature and say what happened. Errors mean: reject the request.
    fn verify_webhook(&self, headers: &HeaderMap, body: &[u8]) -> Result<WebhookEvent>;
}

/// Shared by adapters: is this a submission file?
pub fn is_catalog_file(path: &str) -> bool {
    path.strip_prefix("catalog/")
        .is_some_and(|rest| rest.ends_with(".json") && !rest.contains('/'))
}

/// Shared by adapters: may a submission pull request change this file? Only files directly in
/// catalog/ (the .json, an uploaded .xdc, the README); anything else needs a normal code review.
pub fn is_in_catalog(path: &str) -> bool {
    path.strip_prefix("catalog/")
        .is_some_and(|rest| !rest.is_empty() && !rest.contains('/') && rest != "." && rest != "..")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_files() {
        assert!(is_catalog_file("catalog/my-app.json"));
        assert!(!is_catalog_file("catalog/sub/my-app.json"));
        assert!(!is_catalog_file("catalog.json"));
        assert!(!is_catalog_file("site/catalog/x.json"));
        assert!(is_in_catalog("catalog/my-app.xdc"));
        assert!(is_in_catalog("catalog/README.md"));
        assert!(!is_in_catalog("catalog/sub/x.json"));
        assert!(!is_in_catalog("site/app.js"));
        assert!(!is_in_catalog(".github/workflows/submission.yml"));
    }
}
