//! A forge on the local disk, for development, tests and demos without GitHub.
//!
//! XDCSTORE_LOCAL_DIR holds one folder per pull request number, each a review bundle as
//! scripts/review/run.mjs writes it (index.json + one folder per app). index.json may also carry
//! `head_ref` (default `submission/pr-<n>`) and `same_repo` (default true) to play a fork, and
//! `outside_catalog` (default none) to play a pull request that also changes files outside catalog/.
//!
//! Everything the store would do on a real forge is appended to actions.jsonl instead. Commits land
//! in branches/<branch>/, merged files in main/, and branch heads are kept in branches.json.

use super::{Bundle, Forge, NewPullRequest, PullRequest, WebhookEvent, is_catalog_file};
use anyhow::{Result, anyhow};
use async_trait::async_trait;
use axum::http::HeaderMap;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Local {
    dir: PathBuf,
    /// Serialises read-modify-write of branches.json.
    lock: Mutex<()>,
}

impl Local {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            lock: Mutex::new(()),
        }
    }

    fn log(&self, action: Value) -> Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join("actions.jsonl"))?;
        writeln!(f, "{action}")?;
        Ok(())
    }

    fn merged(&self, number: u64) -> bool {
        std::fs::read_to_string(self.dir.join("actions.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .any(|v| v["action"] == "merge" && v["pr"] == number)
    }

    fn branches(&self) -> Map<String, Value> {
        std::fs::read_to_string(self.dir.join("branches.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn set_branch(&self, branch: &str, sha: Option<&str>) -> Result<()> {
        let mut b = self.branches();
        match sha {
            Some(sha) => b.insert(branch.into(), sha.into()),
            None => b.remove(branch),
        };
        std::fs::write(self.dir.join("branches.json"), Value::Object(b).to_string())?;
        Ok(())
    }

    /// Where a branch points: branches.json, else the head of the pull request it belongs to.
    fn branch_head(&self, branch: &str) -> Option<String> {
        if let Some(sha) = self.branches().get(branch).and_then(Value::as_str) {
            return Some(sha.into());
        }
        numbers(&self.dir)
            .into_iter()
            .filter_map(|n| self.index(n).ok().map(|ix| (n, ix)))
            .find(|(n, ix)| head_ref(*n, ix) == branch)
            .and_then(|(_, ix)| ix["head_sha"].as_str().map(String::from))
    }

    fn index(&self, number: u64) -> Result<Value> {
        let p = self.dir.join(number.to_string()).join("index.json");
        Ok(serde_json::from_str(&std::fs::read_to_string(p)?)?)
    }

    fn read(&self, number: u64) -> Result<PullRequest> {
        let ix = self.index(number)?;
        let apps = ix["apps"].as_array().cloned().unwrap_or_default();
        let catalog_files = apps
            .iter()
            .filter_map(|a| a["id"].as_str())
            .map(|id| format!("catalog/{id}.json"))
            .filter(|f| is_catalog_file(f))
            .collect();
        // a local pull request plays one that also changes other files with "outside_catalog": [...]
        let outside_catalog = ix["outside_catalog"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|f| f.as_str().map(String::from))
            .collect();
        let head_ref = head_ref(number, &ix);
        let same_repo = ix["same_repo"].as_bool().unwrap_or(true);
        // a fork's branch can't be pushed to, so only same-repo branches move
        let head_sha = same_repo
            .then(|| {
                self.branches()
                    .get(&head_ref)
                    .and_then(Value::as_str)
                    .map(String::from)
            })
            .flatten()
            .or_else(|| ix["head_sha"].as_str().map(String::from))
            .unwrap_or_else(|| "0000000000000000".into());
        Ok(PullRequest {
            number,
            title: ix["title"].as_str().unwrap_or("Local submission").into(),
            author: ix["author"].as_str().unwrap_or("local").into(),
            head_sha,
            url: format!("file://{}", self.dir.join(number.to_string()).display()),
            state: if self.merged(number) {
                "merged".into()
            } else {
                "open".into()
            },
            head_ref,
            same_repo,
            catalog_files,
            outside_catalog,
        })
    }

    fn write_tree(&self, root: &Path, files: &[(String, Vec<u8>)]) -> Result<()> {
        for (path, data) in files {
            if path
                .split('/')
                .any(|c| c.is_empty() || c == "." || c == "..")
            {
                return Err(anyhow!("bad path {path}"));
            }
            let p = root.join(path);
            std::fs::create_dir_all(p.parent().unwrap())?;
            std::fs::write(p, data)?;
        }
        Ok(())
    }

    /// "Merge" a branch: copy what was committed on it into main/.
    fn land(&self, branch: &str) -> Result<()> {
        let src = self.dir.join("branches").join(branch);
        if src.is_dir() {
            copy_dir(&src, &self.dir.join("main"))?;
        }
        Ok(())
    }
}

fn head_ref(number: u64, ix: &Value) -> String {
    ix["head_ref"]
        .as_str()
        .map(String::from)
        .unwrap_or_else(|| format!("submission/pr-{number}"))
}

fn fake_sha(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p.as_bytes());
        h.update([0]);
    }
    hex::encode(h.finalize())[..40].to_string()
}

fn copy_dir(from: &Path, to: &Path) -> Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let target = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &target)?;
        } else {
            std::fs::copy(e.path(), target)?;
        }
    }
    Ok(())
}

fn numbers(dir: &Path) -> Vec<u64> {
    let mut n: Vec<u64> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse().ok())
        .collect();
    n.sort_unstable();
    n
}

#[async_trait]
impl Forge for Local {
    fn name(&self) -> &'static str {
        "local"
    }

    async fn open_submissions(&self) -> Result<Vec<PullRequest>> {
        Ok(numbers(&self.dir)
            .into_iter()
            .filter_map(|n| self.read(n).ok())
            .filter(|pr| pr.state == "open")
            .collect())
    }

    async fn pull_request(&self, number: u64) -> Result<PullRequest> {
        self.read(number)
    }

    async fn review_bundle(&self, pr: &PullRequest) -> Result<Option<Bundle>> {
        let dir = self.dir.join(pr.number.to_string());
        Ok(dir.join("index.json").exists().then_some(Bundle::Dir(dir)))
    }

    async fn open_pull_request(&self, new: NewPullRequest) -> Result<PullRequest> {
        let _g = self.lock.lock().unwrap();
        let number = numbers(&self.dir).last().copied().unwrap_or(0) + 1;
        let dir = self.dir.join(number.to_string());
        std::fs::create_dir_all(&dir)?;
        self.write_tree(&dir.join("pr-files"), &new.files)?;
        let ids: Vec<Value> = new
            .files
            .iter()
            .filter_map(|(p, _)| p.strip_prefix("catalog/")?.strip_suffix(".json"))
            .map(|id| json!({ "id": id, "ok": false }))
            .collect();
        let sha = fake_sha(&[&new.branch, &new.title]);
        std::fs::write(
            dir.join("index.json"),
            json!({ "title": new.title, "author": "local", "head_ref": new.branch, "head_sha": sha, "apps": ids }).to_string(),
        )?;
        std::fs::write(
            dir.join("opened.json"),
            json!({ "title": new.title, "body": new.body, "branch": new.branch }).to_string(),
        )?;
        self.log(json!({ "action": "open", "pr": number, "branch": new.branch, "files": new.files.iter().map(|f| &f.0).collect::<Vec<_>>() }))?;
        self.read(number)
    }

    async fn update_pull_request(
        &self,
        number: u64,
        title: Option<&str>,
        body: Option<&str>,
    ) -> Result<()> {
        self.log(json!({ "action": "update", "pr": number, "title": title, "body": body }))
    }

    async fn comment(&self, number: u64, body: &str) -> Result<()> {
        self.log(json!({ "action": "comment", "pr": number, "body": body }))
    }

    async fn merge(&self, pr: &PullRequest, head_sha: &str, message: &str) -> Result<()> {
        let current = self.read(pr.number)?;
        if current.head_sha != head_sha {
            return Err(anyhow!("the pull request changed since the review"));
        }
        self.land(&current.head_ref)?;
        self.log(json!({ "action": "merge", "pr": pr.number, "sha": head_sha, "message": message }))
    }

    async fn commit_to_branch(
        &self,
        branch: &str,
        parent: &str,
        files: Vec<(String, Vec<u8>)>,
        message: &str,
    ) -> Result<String> {
        let _g = self.lock.lock().unwrap();
        let current = self.branch_head(branch);
        if current.as_deref() != Some(parent) {
            return Err(anyhow!(
                "{branch} moved: it is at {current:?}, not {parent}"
            ));
        }
        self.write_tree(&self.dir.join("branches").join(branch), &files)?;
        let paths: Vec<&str> = files.iter().map(|f| f.0.as_str()).collect();
        let sha = fake_sha(&[parent, message, &paths.join(",")]);
        self.set_branch(branch, Some(&sha))?;
        self.log(json!({ "action": "commit", "branch": branch, "parent": parent, "sha": sha, "message": message, "files": paths }))?;
        Ok(sha)
    }

    async fn create_branch(&self, branch: &str, sha: &str) -> Result<()> {
        let _g = self.lock.lock().unwrap();
        if self.branches().contains_key(branch) {
            return Err(anyhow!("{branch} already exists"));
        }
        self.set_branch(branch, Some(sha))?;
        self.log(json!({ "action": "branch", "branch": branch, "sha": sha }))
    }

    async fn delete_branch(&self, branch: &str) -> Result<()> {
        let _g = self.lock.lock().unwrap();
        self.set_branch(branch, None)?;
        self.log(json!({ "action": "delete-branch", "branch": branch }))
    }

    async fn merge_branch(&self, branch: &str, message: &str) -> Result<()> {
        self.land(branch)?;
        // a fork's pull request counts as merged once its commit is on main
        let pr = branch
            .strip_prefix("review/pr-")
            .and_then(|n| n.parse::<u64>().ok());
        self.log(json!({ "action": "merge", "branch": branch, "pr": pr, "message": message }))
    }

    async fn read_file(&self, path: &str) -> Result<Option<Vec<u8>>> {
        if path
            .split('/')
            .any(|c| c.is_empty() || c == "." || c == "..")
        {
            return Err(anyhow!("bad path {path}"));
        }
        match std::fs::read(self.dir.join("main").join(path)) {
            Ok(d) => Ok(Some(d)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    fn verify_webhook(&self, _headers: &HeaderMap, _body: &[u8]) -> Result<WebhookEvent> {
        Err(anyhow!("the local forge has no webhooks"))
    }
}
