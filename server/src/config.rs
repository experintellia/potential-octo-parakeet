//! Configuration, all from environment variables so the same binary runs anywhere (a VPS, a container).
//! Nothing here assumes a domain: the public URL is whatever XDCSTORE_PUBLIC_URL says.

use crate::db::Role;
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
    /// Delta Chat login through a deltachat-loginbot instance (an OAuth2 provider). Unset = off.
    pub deltachat: Option<DeltaChatLogin>,
    /// Fediverse login (Mastodon-compatible servers and Misskey forks). On unless XDCSTORE_FEDIVERSE=0.
    pub fediverse: bool,
    /// Login identities that get the reviewer or moderator role when they sign in, e.g.
    /// `dc:1234ABCD…` or `fedi:@simon@fediverse.example`. Roles can also be given in the moderation UI.
    pub reviewers: Vec<String>,
    pub moderators: Vec<String>,
    /// Origins of the store pages a login may return to with a store token, e.g. https://apps.slothful.chat.
    /// The store is static and usually on another origin than this service.
    pub store_origins: Vec<String>,
    /// Where the static JSON (rating averages, approved reviews) is written; see export.rs.
    pub export_dir: PathBuf,
    pub export_secs: u64,
    pub export_hook: Option<String>,
    /// The store's apps.json (URL or file), so only real apps can be rated; see catalog.rs. Default:
    /// `<first store origin>/apps.json`.
    pub apps_source: Option<String>,
    /// Tests only: let Fediverse login talk plain http to loopback addresses (mock servers).
    pub insecure_fediverse: bool,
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

pub struct DeltaChatLogin {
    /// Base URL of the loginbot, e.g. https://login.example.org (it serves /authorize and /token).
    pub url: String,
    pub client_id: String,
    pub client_secret: String,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn list(name: &str) -> Vec<String> {
    var(name)
        .unwrap_or_default()
        .split(',')
        .map(|o| o.trim().to_string())
        .filter(|o| !o.is_empty())
        .collect()
}

fn origins(name: &str) -> Vec<String> {
    list(name)
        .into_iter()
        .map(|o| o.trim_end_matches('/').to_string())
        .collect()
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let data_dir: PathBuf = var("XDCSTORE_DATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| "data".into());
        Ok(Self {
            export_dir: var("XDCSTORE_EXPORT_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| data_dir.join("public")),
            export_secs: var("XDCSTORE_EXPORT_SECS")
                .and_then(|v| v.parse().ok())
                .unwrap_or(300),
            export_hook: var("XDCSTORE_EXPORT_HOOK"),
            listen: var("XDCSTORE_LISTEN").unwrap_or_else(|| "127.0.0.1:8080".into()),
            public_url: var("XDCSTORE_PUBLIC_URL").map(|u| u.trim_end_matches('/').to_string()),
            data_dir,
            deltachat: match (
                var("XDCSTORE_DELTACHAT_URL"),
                var("XDCSTORE_DELTACHAT_CLIENT_ID"),
                var("XDCSTORE_DELTACHAT_CLIENT_SECRET"),
            ) {
                (Some(url), Some(client_id), Some(client_secret)) => Some(DeltaChatLogin {
                    url: url.trim_end_matches('/').to_string(),
                    client_id,
                    client_secret,
                }),
                (None, None, None) => None,
                _ => bail!(
                    "Delta Chat login needs all of XDCSTORE_DELTACHAT_URL, _CLIENT_ID and _CLIENT_SECRET"
                ),
            },
            fediverse: var("XDCSTORE_FEDIVERSE").is_none_or(|v| v != "0"),
            reviewers: list("XDCSTORE_REVIEWERS"),
            moderators: list("XDCSTORE_MODERATORS"),
            apps_source: var("XDCSTORE_APPS").or_else(|| {
                origins("XDCSTORE_STORE_ORIGINS")
                    .first()
                    .map(|o| format!("{o}/apps.json"))
            }),
            store_origins: origins("XDCSTORE_STORE_ORIGINS"),
            insecure_fediverse: var("XDCSTORE_INSECURE_FEDIVERSE").is_some_and(|v| v == "1"),
            monaco_dir: var("XDCSTORE_MONACO_DIR").map(PathBuf::from),
            submit_enabled: var("XDCSTORE_SUBMIT").is_some_and(|v| v == "1"),
            submit_origins: match origins("XDCSTORE_SUBMIT_ORIGINS") {
                o if o.is_empty() => origins("XDCSTORE_STORE_ORIGINS"),
                o => o,
            },
        })
    }

    /// The public URL, or a guess from the listen address for local runs. Login callbacks go here.
    pub fn base_url(&self) -> String {
        self.public_url
            .clone()
            .unwrap_or_else(|| format!("http://{}", self.listen))
    }

    /// The role configuration gives `identity`, if any.
    pub fn configured_role(&self, identity: &str) -> Option<Role> {
        if self.reviewers.iter().any(|i| i == identity) {
            Some(Role::Reviewer)
        } else if self.moderators.iter().any(|i| i == identity) {
            Some(Role::Moderator)
        } else {
            None
        }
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
