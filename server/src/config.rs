//! Configuration, all from environment variables so the same binary runs anywhere (a VPS, a container).
//! Nothing here assumes a domain: the public URL is whatever XDCSTORE_PUBLIC_URL says.

use crate::forge::{Forge, github, local};
use anyhow::{Context, Result, bail};
use std::path::PathBuf;
use std::sync::Arc;

pub struct Config {
    /// Address to listen on, e.g. 127.0.0.1:8080 behind a reverse proxy with TLS.
    pub listen: String,
    /// Public base URL of this service, e.g. https://review.apps.slothful.chat. Optional; when it is https,
    /// cookies are marked Secure.
    pub public_url: Option<String>,
    /// SQLite database and cached review bundles live here.
    pub data_dir: PathBuf,
    /// Temporary reviewer login until Fediverse and Delta Chat login exist: whoever knows this token
    /// can sign in as reviewer. Unset = nobody can sign in.
    pub reviewer_token: Option<String>,
    /// Serve the Monaco editor from this local directory (the package's min/vs folder) instead of the
    /// jsDelivr CDN, for instances that don't want a third-party CDN.
    pub monaco_dir: Option<PathBuf>,
    /// XDCSTORE_SUBMIT=1 turns on POST /api/submit: anyone can upload an .xdc and the service opens
    /// the pull request for them. Off by default.
    pub submit_enabled: bool,
    /// Origins (comma separated) of the store pages allowed to call /api/submit from the browser,
    /// e.g. https://apps.slothful.chat. The store itself is static and usually on another origin.
    pub submit_origins: Vec<String>,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

impl Config {
    pub fn from_env() -> Result<Self> {
        Ok(Self {
            listen: var("XDCSTORE_LISTEN").unwrap_or_else(|| "127.0.0.1:8080".into()),
            public_url: var("XDCSTORE_PUBLIC_URL").map(|u| u.trim_end_matches('/').to_string()),
            data_dir: var("XDCSTORE_DATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| "data".into()),
            reviewer_token: var("XDCSTORE_REVIEWER_TOKEN"),
            monaco_dir: var("XDCSTORE_MONACO_DIR").map(PathBuf::from),
            submit_enabled: var("XDCSTORE_SUBMIT").is_some_and(|v| v == "1"),
            submit_origins: var("XDCSTORE_SUBMIT_ORIGINS")
                .unwrap_or_default()
                .split(',')
                .map(|o| o.trim().trim_end_matches('/').to_string())
                .filter(|o| !o.is_empty())
                .collect(),
        })
    }

    pub fn secure_cookies(&self) -> bool {
        self.public_url
            .as_deref()
            .is_some_and(|u| u.starts_with("https://"))
    }
}

/// Pick the forge adapter. XDCSTORE_FORGE = github (default) | local. New adapters get a branch here.
pub fn forge_from_env() -> Result<Arc<dyn Forge>> {
    match var("XDCSTORE_FORGE").as_deref().unwrap_or("github") {
        "github" => {
            let repo = var("GITHUB_REPO")
                .context("GITHUB_REPO (owner/name of the catalog repository) is required")?;
            let branch = var("GITHUB_BRANCH").unwrap_or_else(|| "main".into());
            let auth = if let Some(app_id) = var("GITHUB_APP_ID") {
                let pem = match var("GITHUB_APP_PRIVATE_KEY") {
                    Some(k) => k.replace("\\n", "\n"),
                    None => std::fs::read_to_string(
                        var("GITHUB_APP_PRIVATE_KEY_FILE")
                            .context("GITHUB_APP_PRIVATE_KEY or _FILE is required")?,
                    )?,
                };
                github::Auth::App {
                    app_id,
                    key: github::GitHub::app_key(&pem)?,
                }
            } else if let Some(t) = var("GITHUB_TOKEN") {
                tracing::warn!(
                    "using GITHUB_TOKEN instead of a GitHub App; fine for development only"
                );
                github::Auth::Token(t)
            } else {
                bail!(
                    "set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY (or GITHUB_TOKEN for development)"
                );
            };
            Ok(Arc::new(github::GitHub::new(
                repo,
                branch,
                auth,
                var("GITHUB_WEBHOOK_SECRET"),
            )?))
        }
        "local" => {
            let dir = var("XDCSTORE_LOCAL_DIR")
                .context("XDCSTORE_LOCAL_DIR is required for the local forge")?;
            Ok(Arc::new(local::Local::new(dir.into())))
        }
        other => bail!("unknown XDCSTORE_FORGE {other:?} (github or local)"),
    }
}
