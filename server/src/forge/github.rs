//! GitHub adapter, authenticated as a GitHub App.
//!
//! A GitHub App instead of a bot account: its installation tokens live one hour and only reach the
//! repositories it is installed on, with the permissions it asked for. Every store instance registers
//! its own app (docs/SERVER.md explains the app-manifest flow) and passes:
//!
//!   GITHUB_REPO               owner/name of the catalog repository
//!   GITHUB_APP_ID             the app's id
//!   GITHUB_APP_PRIVATE_KEY    its private key (PEM), or GITHUB_APP_PRIVATE_KEY_FILE with a path
//!   GITHUB_WEBHOOK_SECRET     the app's webhook secret
//!
//! For local development a personal token in GITHUB_TOKEN works instead of the app.

use super::{
    Bundle, Forge, NewPullRequest, PullRequest, WebhookEvent, is_catalog_file, is_in_catalog,
};
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use axum::http::HeaderMap;
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

const API: &str = "https://api.github.com";

pub enum Auth {
    App {
        app_id: String,
        key: jsonwebtoken::EncodingKey,
    },
    Token(String),
}

pub struct GitHub {
    repo: String,
    branch: String,
    auth: Auth,
    webhook_secret: Option<String>,
    http: reqwest::Client,
    token: Mutex<Option<(String, Instant)>>,
    /// Base URL, overridable for tests.
    api: String,
}

impl GitHub {
    pub fn new(
        repo: String,
        branch: String,
        auth: Auth,
        webhook_secret: Option<String>,
    ) -> Result<Self> {
        if !repo.contains('/') {
            bail!("GITHUB_REPO must be owner/name");
        }
        let http = reqwest::Client::builder()
            .user_agent("xdcstore")
            .timeout(Duration::from_secs(60))
            .build()?;
        Ok(Self {
            repo,
            branch,
            auth,
            webhook_secret,
            http,
            token: Mutex::new(None),
            api: API.into(),
        })
    }

    pub fn app_key(pem: &str) -> Result<jsonwebtoken::EncodingKey> {
        jsonwebtoken::EncodingKey::from_rsa_pem(pem.as_bytes())
            .context("GITHUB_APP_PRIVATE_KEY is not an RSA PEM key")
    }

    /// An installation token (cached until shortly before it expires), or the personal token.
    async fn token(&self) -> Result<String> {
        let (app_id, key) = match &self.auth {
            Auth::Token(t) => return Ok(t.clone()),
            Auth::App { app_id, key } => (app_id, key),
        };
        let mut cached = self.token.lock().await;
        if let Some((t, until)) = cached.as_ref()
            && Instant::now() < *until
        {
            return Ok(t.clone());
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let claims = json!({ "iat": now - 60, "exp": now + 540, "iss": app_id });
        let jwt = jsonwebtoken::encode(
            &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256),
            &claims,
            key,
        )?;
        let inst: Value = self
            .send(
                self.http
                    .get(format!("{}/repos/{}/installation", self.api, self.repo))
                    .bearer_auth(&jwt),
            )
            .await?;
        let id = inst["id"]
            .as_u64()
            .ok_or_else(|| anyhow!("the GitHub App is not installed on {}", self.repo))?;
        let tok: Value = self
            .send(
                self.http
                    .post(format!("{}/app/installations/{id}/access_tokens", self.api))
                    .bearer_auth(&jwt),
            )
            .await?;
        let t = tok["token"]
            .as_str()
            .ok_or_else(|| anyhow!("no installation token"))?
            .to_string();
        *cached = Some((t.clone(), Instant::now() + Duration::from_secs(50 * 60)));
        Ok(t)
    }

    async fn send(&self, req: reqwest::RequestBuilder) -> Result<Value> {
        let res = req
            .header("accept", "application/vnd.github+json")
            .header("x-github-api-version", "2022-11-28")
            .send()
            .await?;
        let status = res.status();
        let text = res.text().await?;
        if !status.is_success() {
            bail!(
                "GitHub API {status}: {}",
                text.chars().take(300).collect::<String>()
            );
        }
        Ok(if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text)?
        })
    }

    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let mut req = self
            .http
            .request(method, format!("{}/repos/{}/{path}", self.api, self.repo))
            .bearer_auth(self.token().await?);
        if let Some(b) = body {
            req = req.json(&b);
        }
        self.send(req).await
    }

    async fn get(&self, path: &str) -> Result<Value> {
        self.call(reqwest::Method::GET, path, None).await
    }

    /// The pull request's changed files, as the API lists them (filename, previous_filename, ...).
    async fn changed_files(&self, number: u64) -> Result<Vec<Value>> {
        let mut out = vec![];
        for page in 1.. {
            let batch = self
                .get(&format!("pulls/{number}/files?per_page=100&page={page}"))
                .await?;
            let batch = batch.as_array().cloned().unwrap_or_default();
            let last = batch.len() < 100;
            out.extend(batch);
            if last {
                break;
            }
        }
        Ok(out)
    }

    async fn to_pr(&self, v: &Value) -> Result<PullRequest> {
        let number = v["number"]
            .as_u64()
            .ok_or_else(|| anyhow!("pull request without number"))?;
        let files = self.changed_files(number).await?;
        Ok(parse_pr(v, &files, &self.repo))
    }

    /// The newest unexpired artifact called `name` that submission.yml made, or None. The name alone
    /// proves nothing: anyone who opens a pull request can change the workflows that run on
    /// `pull_request` (test.yml) to upload an artifact with any name. So the artifact's run must be
    /// submission.yml as the catalog repository has it: run for a pull request with
    /// `pull_request_target` (the workflow file comes from the base branch, never from the pull
    /// request), or by hand on the default branch.
    async fn trusted_artifact(&self, name: &str) -> Result<Option<Value>> {
        let mut found = vec![];
        for page in 1..=10 {
            let list = self
                .get(&format!(
                    "actions/artifacts?name={name}&per_page=100&page={page}"
                ))
                .await?;
            let batch = list["artifacts"].as_array().cloned().unwrap_or_default();
            let last = batch.len() < 100;
            found.extend(batch.into_iter().filter(|a| a["expired"] == false));
            if last {
                break;
            }
        }
        // newest first (ISO timestamps sort as text)
        found.sort_by(|a, b| b["created_at"].as_str().cmp(&a["created_at"].as_str()));
        for art in found {
            let Some(run_id) = art["workflow_run"]["id"].as_u64() else {
                continue;
            };
            let run = self.get(&format!("actions/runs/{run_id}")).await?;
            if trusted_run(&run, &self.repo, &self.branch) {
                return Ok(Some(art));
            }
            tracing::warn!(
                "ignoring artifact {name} from run {run_id} ({} on {}): not a submission.yml run",
                run["path"].as_str().unwrap_or("?"),
                run["event"].as_str().unwrap_or("?"),
            );
        }
        Ok(None)
    }

    async fn branch_head(&self, branch: &str) -> Result<String> {
        let head = self.get(&format!("git/ref/heads/{branch}")).await?;
        Ok(head["object"]["sha"]
            .as_str()
            .ok_or_else(|| anyhow!("no branch {branch}"))?
            .to_string())
    }

    /// One commit with `files` on top of `branch`; returns the new commit sha. With `expect`, refuses
    /// when the branch moved away from that commit.
    async fn commit_on(
        &self,
        branch: &str,
        expect: Option<&str>,
        files: Vec<(String, Vec<u8>)>,
        message: &str,
    ) -> Result<String> {
        let parent = self.branch_head(branch).await?;
        if expect.is_some_and(|e| e != parent) {
            bail!("{branch} has new commits since the review");
        }
        let commit = self.get(&format!("git/commits/{parent}")).await?;
        let mut tree = vec![];
        for (path, data) in files {
            let blob = self
                .call(
                    reqwest::Method::POST,
                    "git/blobs",
                    Some(json!({ "content": B64.encode(&data), "encoding": "base64" })),
                )
                .await?;
            tree.push(
                json!({ "path": path, "mode": "100644", "type": "blob", "sha": blob["sha"] }),
            );
        }
        let tree = self
            .call(
                reqwest::Method::POST,
                "git/trees",
                Some(json!({ "base_tree": commit["tree"]["sha"], "tree": tree })),
            )
            .await?;
        let new = self
            .call(
                reqwest::Method::POST,
                "git/commits",
                Some(json!({ "message": message, "tree": tree["sha"], "parents": [parent] })),
            )
            .await?;
        let sha = new["sha"]
            .as_str()
            .ok_or_else(|| anyhow!("commit failed"))?
            .to_string();
        // force: false, so a push that landed in between makes this fail instead of being overwritten
        self.call(
            reqwest::Method::PATCH,
            &format!("git/refs/heads/{branch}"),
            Some(json!({ "sha": sha, "force": false })),
        )
        .await?;
        Ok(sha)
    }
}

#[async_trait]
impl Forge for GitHub {
    fn name(&self) -> &'static str {
        "github"
    }

    async fn open_submissions(&self) -> Result<Vec<PullRequest>> {
        let list = self.get("pulls?state=open&per_page=100").await?;
        let mut out = vec![];
        for v in list.as_array().into_iter().flatten() {
            let pr = self.to_pr(v).await?;
            if !pr.catalog_files.is_empty() {
                out.push(pr);
            }
        }
        Ok(out)
    }

    async fn pull_request(&self, number: u64) -> Result<PullRequest> {
        let v = self.get(&format!("pulls/{number}")).await?;
        self.to_pr(&v).await
    }

    async fn review_bundle(&self, pr: &PullRequest) -> Result<Option<Bundle>> {
        // .github/workflows/submission.yml names the artifact after the PR and its head commit; the ai
        // job uploads the same bundle with the AI parts as <name>-ai, which is preferred
        let short: String = pr.head_sha.chars().take(12).collect();
        let name = format!("review-pr-{}-{short}", pr.number);
        let mut found = None;
        for n in [format!("{name}-ai"), name] {
            found = self.trusted_artifact(&n).await?;
            if found.is_some() {
                break;
            }
        }
        let Some(art) = found else {
            return Ok(None);
        };
        let url = art["archive_download_url"]
            .as_str()
            .ok_or_else(|| anyhow!("artifact without download url"))?;
        // GitHub answers with a redirect to blob storage; reqwest drops the token on that hop
        let res = self
            .http
            .get(url)
            .bearer_auth(self.token().await?)
            .send()
            .await?
            .error_for_status()?;
        Ok(Some(Bundle::Zip(res.bytes().await?.to_vec())))
    }

    async fn open_pull_request(&self, new: NewPullRequest) -> Result<PullRequest> {
        let base = self.get(&format!("git/ref/heads/{}", self.branch)).await?;
        self.call(
            reqwest::Method::POST,
            "git/refs",
            Some(json!({ "ref": format!("refs/heads/{}", new.branch), "sha": base["object"]["sha"] })),
        )
        .await?;
        self.commit_on(&new.branch, None, new.files, &new.title)
            .await?;
        let v = self
            .call(
                reqwest::Method::POST,
                "pulls",
                Some(json!({ "title": new.title, "body": new.body, "head": new.branch, "base": self.branch })),
            )
            .await?;
        self.to_pr(&v).await
    }

    async fn update_pull_request(
        &self,
        number: u64,
        title: Option<&str>,
        body: Option<&str>,
    ) -> Result<()> {
        let mut patch = serde_json::Map::new();
        if let Some(t) = title {
            patch.insert("title".into(), t.into());
        }
        if let Some(b) = body {
            patch.insert("body".into(), b.into());
        }
        self.call(
            reqwest::Method::PATCH,
            &format!("pulls/{number}"),
            Some(Value::Object(patch)),
        )
        .await?;
        Ok(())
    }

    async fn comment(&self, number: u64, body: &str) -> Result<()> {
        self.call(
            reqwest::Method::POST,
            &format!("issues/{number}/comments"),
            Some(json!({ "body": body })),
        )
        .await?;
        Ok(())
    }

    async fn merge(&self, pr: &PullRequest, head_sha: &str, message: &str) -> Result<()> {
        // `sha` makes GitHub refuse the merge if the PR moved since the review
        self.call(
            reqwest::Method::PUT,
            &format!("pulls/{}/merge", pr.number),
            Some(json!({ "sha": head_sha, "merge_method": "squash", "commit_title": message })),
        )
        .await?;
        Ok(())
    }

    async fn commit_to_branch(
        &self,
        branch: &str,
        parent: &str,
        files: Vec<(String, Vec<u8>)>,
        message: &str,
    ) -> Result<String> {
        self.commit_on(branch, Some(parent), files, message).await
    }

    async fn create_branch(&self, branch: &str, sha: &str) -> Result<()> {
        self.call(
            reqwest::Method::POST,
            "git/refs",
            Some(json!({ "ref": format!("refs/heads/{branch}"), "sha": sha })),
        )
        .await?;
        Ok(())
    }

    async fn delete_branch(&self, branch: &str) -> Result<()> {
        self.call(
            reqwest::Method::DELETE,
            &format!("git/refs/heads/{branch}"),
            None,
        )
        .await?;
        Ok(())
    }

    async fn merge_branch(&self, branch: &str, message: &str) -> Result<()> {
        self.call(
            reqwest::Method::POST,
            "merges",
            Some(json!({ "base": self.branch, "head": branch, "commit_message": message })),
        )
        .await?;
        Ok(())
    }

    async fn read_file(&self, path: &str) -> Result<Option<Vec<u8>>> {
        let res = self
            .http
            .get(format!(
                "{}/repos/{}/contents/{path}?ref={}",
                self.api, self.repo, self.branch
            ))
            .bearer_auth(self.token().await?)
            .header("accept", "application/vnd.github.raw")
            .send()
            .await?;
        match res.status() {
            reqwest::StatusCode::NOT_FOUND => Ok(None),
            st if st.is_success() => Ok(Some(res.bytes().await?.to_vec())),
            st => bail!("GitHub API {st} reading {path}"),
        }
    }

    fn verify_webhook(&self, headers: &HeaderMap, body: &[u8]) -> Result<WebhookEvent> {
        let secret = self
            .webhook_secret
            .as_deref()
            .ok_or_else(|| anyhow!("GITHUB_WEBHOOK_SECRET is not set"))?;
        verify_signature(secret, headers, body)?;
        let event = headers
            .get("x-github-event")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let v: Value = serde_json::from_slice(body)?;
        Ok(match event {
            "ping" => WebhookEvent::Ping,
            "pull_request" => {
                WebhookEvent::PullRequest(v["pull_request"]["number"].as_u64().unwrap_or_default())
            }
            "workflow_run" | "check_suite" => WebhookEvent::ChecksFinished,
            other => WebhookEvent::Other(other.into()),
        })
    }
}

/// A pull request from the API's pull request object and its list of changed files.
fn parse_pr(v: &Value, files: &[Value], repo: &str) -> PullRequest {
    let names = || files.iter().filter_map(|f| f["filename"].as_str());
    // a rename touches its old path too: moving site/app.js to catalog/x.json deletes site/app.js
    let mut outside: Vec<String> = files
        .iter()
        .flat_map(|f| [f["filename"].as_str(), f["previous_filename"].as_str()])
        .flatten()
        .filter(|p| !is_in_catalog(p))
        .map(String::from)
        .collect();
    outside.sort();
    outside.dedup();
    // the files API lists at most 3000; what it leaves out can't be checked, so it counts as outside
    if let Some(total) = v["changed_files"].as_u64()
        && total > files.len() as u64
    {
        outside.push(format!(
            "{} more files the forge didn't list",
            total - files.len() as u64
        ));
    }
    PullRequest {
        number: v["number"].as_u64().unwrap_or_default(),
        title: v["title"].as_str().unwrap_or_default().into(),
        author: v["user"]["login"].as_str().unwrap_or_default().into(),
        head_sha: v["head"]["sha"].as_str().unwrap_or_default().into(),
        url: v["html_url"].as_str().unwrap_or_default().into(),
        state: if v["merged_at"].is_string() {
            "merged".into()
        } else {
            v["state"].as_str().unwrap_or_default().into()
        },
        catalog_files: names()
            .filter(|f| is_catalog_file(f))
            .map(String::from)
            .collect(),
        outside_catalog: outside,
        head_ref: v["head"]["ref"].as_str().unwrap_or_default().into(),
        same_repo: v["head"]["repo"]["full_name"].as_str() == Some(repo),
    }
}

/// Is this workflow run one whose artifacts the store may trust? See `GitHub::trusted_artifact`.
fn trusted_run(run: &Value, repo: &str, default_branch: &str) -> bool {
    // "path" is the workflow file, sometimes with "@<ref>" appended
    let path = run["path"].as_str().unwrap_or_default();
    let path = path.split('@').next().unwrap_or_default();
    let ours = run["repository"]["full_name"].as_str() == Some(repo);
    let event_ok = match run["event"].as_str() {
        Some("pull_request_target") => true,
        Some("workflow_dispatch") => {
            run["head_branch"].as_str() == Some(default_branch)
                && run["head_repository"]["full_name"].as_str() == Some(repo)
        }
        _ => false,
    };
    path == ".github/workflows/submission.yml" && ours && event_ok
}

pub fn verify_signature(secret: &str, headers: &HeaderMap, body: &[u8]) -> Result<()> {
    let sig = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("sha256="))
        .ok_or_else(|| anyhow!("missing signature"))?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())?;
    mac.update(body);
    mac.verify_slice(&hex::decode(sig)?)
        .map_err(|_| anyhow!("bad signature"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_signature() {
        let body = br#"{"zen":"hi"}"#;
        let mut mac = Hmac::<Sha256>::new_from_slice(b"s3cret").unwrap();
        mac.update(body);
        let good = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
        let mut h = HeaderMap::new();
        h.insert("x-hub-signature-256", good.parse().unwrap());
        assert!(verify_signature("s3cret", &h, body).is_ok());
        assert!(verify_signature("other", &h, body).is_err());
        h.insert("x-hub-signature-256", "sha256=00".parse().unwrap());
        assert!(verify_signature("s3cret", &h, body).is_err());
    }

    fn run(path: &str, event: &str, branch: &str) -> Value {
        json!({ "path": path, "event": event, "head_branch": branch,
            "repository": { "full_name": "store/catalog" }, "head_repository": { "full_name": "store/catalog" } })
    }

    #[test]
    fn only_submission_runs_are_trusted() {
        let sub = ".github/workflows/submission.yml";
        assert!(trusted_run(
            &run(sub, "pull_request_target", "x"),
            "store/catalog",
            "main"
        ));
        assert!(trusted_run(
            &run(
                &format!("{sub}@refs/heads/main"),
                "pull_request_target",
                "x"
            ),
            "store/catalog",
            "main"
        ));
        assert!(trusted_run(
            &run(sub, "workflow_dispatch", "main"),
            "store/catalog",
            "main"
        ));
        // a hand-started run elsewhere could use a changed workflow file
        assert!(!trusted_run(
            &run(sub, "workflow_dispatch", "other"),
            "store/catalog",
            "main"
        ));
        // pull_request runs use the workflow files from the pull request
        assert!(!trusted_run(
            &run(sub, "pull_request", "x"),
            "store/catalog",
            "main"
        ));
        assert!(!trusted_run(
            &run(".github/workflows/test.yml", "pull_request_target", "x"),
            "store/catalog",
            "main"
        ));
        assert!(!trusted_run(
            &run(sub, "pull_request_target", "x"),
            "someone/else",
            "main"
        ));
    }

    #[test]
    fn files_outside_catalog() {
        let v = json!({ "number": 7, "head": { "sha": "abc", "ref": "b", "repo": { "full_name": "store/catalog" } }, "changed_files": 3 });
        let files = vec![
            json!({ "filename": "catalog/my-app.json" }),
            json!({ "filename": "catalog/my-app.xdc" }),
            json!({ "filename": "catalog/other.json", "previous_filename": "site/app.js" }),
        ];
        let pr = parse_pr(&v, &files, "store/catalog");
        assert_eq!(
            pr.catalog_files,
            ["catalog/my-app.json", "catalog/other.json"]
        );
        assert_eq!(pr.outside_catalog, ["site/app.js"]);
        assert!(pr.same_repo);
        let v = json!({ "number": 7, "changed_files": 3001 });
        let pr = parse_pr(&v, &files[..1], "store/catalog");
        assert_eq!(
            pr.outside_catalog,
            ["3000 more files the forge didn't list"]
        );
    }

    /// A fake GitHub API: two artifacts with the bundle's name, the newer one from a pull_request run
    /// of test.yml (what a fork can make), the older one from submission.yml.
    async fn fake_api(trusted_too: bool) -> String {
        use axum::{Router, extract::Path as P, routing::get};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let b = base.clone();
        let app = Router::new()
            .route(
                "/repos/store/catalog/actions/artifacts",
                get(move |q: axum::extract::RawQuery| {
                    let b = b.clone();
                    async move {
                        let q = q.0.unwrap_or_default();
                        let mut arts = vec![];
                        if q.contains("name=review-pr-7-abcdef012345&") {
                            arts.push(json!({ "id": 2, "expired": false, "created_at": "2026-12-02T00:00:00Z",
                                "archive_download_url": format!("{b}/zip/forged"), "workflow_run": { "id": 20 } }));
                            if trusted_too {
                                arts.push(json!({ "id": 1, "expired": false, "created_at": "2026-12-01T00:00:00Z",
                                    "archive_download_url": format!("{b}/zip/real"), "workflow_run": { "id": 10 } }));
                            }
                        }
                        axum::Json(json!({ "total_count": arts.len(), "artifacts": arts }))
                    }
                }),
            )
            .route(
                "/repos/store/catalog/actions/runs/{id}",
                get(|P(id): P<u64>| async move {
                    axum::Json(if id == 10 {
                        run(".github/workflows/submission.yml", "pull_request_target", "submission/x")
                    } else {
                        run(".github/workflows/test.yml", "pull_request", "submission/x")
                    })
                }),
            )
            .route("/zip/{which}", get(|P(w): P<String>| async move { w }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    fn pr7() -> PullRequest {
        parse_pr(
            &json!({ "number": 7, "head": { "sha": "abcdef0123456789" } }),
            &[],
            "store/catalog",
        )
    }

    #[tokio::test]
    async fn bundle_must_come_from_submission_workflow() {
        for (trusted_too, want) in [(true, Some("real")), (false, None)] {
            let mut gh = GitHub::new(
                "store/catalog".into(),
                "main".into(),
                Auth::Token("t".into()),
                None,
            )
            .unwrap();
            gh.api = fake_api(trusted_too).await;
            let got = match gh.review_bundle(&pr7()).await.unwrap() {
                Some(Bundle::Zip(b)) => Some(String::from_utf8(b).unwrap()),
                Some(Bundle::Dir(_)) => panic!("not a zip"),
                None => None,
            };
            assert_eq!(got.as_deref(), want);
        }
    }
}
