//! The store's app list, so only real apps can be rated (and a made-up id can't grow the public
//! `ratings.json`). It is the store's own `apps.json`, read from XDCSTORE_APPS (a URL or a file path),
//! by default `<first XDCSTORE_STORE_ORIGINS>/apps.json`. It is reloaded every 10 minutes when it is
//! used. With neither set (local runs), any well-formed app id is accepted.

use anyhow::{Context, Result};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// How long a loaded list is used before it is loaded again.
const FRESH: Duration = Duration::from_secs(600);
/// How soon to try again when the list couldn't be loaded.
const RETRY: Duration = Duration::from_secs(10);

pub struct Catalog {
    source: Option<String>,
    state: Mutex<Loaded>,
}

#[derive(Default)]
struct Loaded {
    ids: Option<Arc<HashSet<String>>>,
    tried: Option<Instant>,
}

/// What is known about an app id.
#[derive(Debug, PartialEq)]
pub enum Known {
    Yes,
    No,
    /// No app list is configured: every well-formed id counts.
    NoList,
    /// The list is configured but couldn't be loaded yet.
    Unavailable,
}

impl Catalog {
    pub fn new(source: Option<String>) -> Self {
        Self {
            source,
            state: Mutex::default(),
        }
    }

    /// Is `id` an app in the store?
    pub async fn knows(&self, id: &str) -> Known {
        let Some(source) = &self.source else {
            return Known::NoList;
        };
        let mut st = self.state.lock().await;
        let wait = if st.ids.is_some() { FRESH } else { RETRY };
        if st.tried.is_none_or(|t| t.elapsed() >= wait) {
            st.tried = Some(Instant::now());
            match load(source).await {
                Ok(ids) => st.ids = Some(Arc::new(ids)),
                // keep the last list we had
                Err(e) => tracing::warn!("app list {source}: {e:#}"),
            }
        }
        match &st.ids {
            Some(ids) if ids.contains(id) => Known::Yes,
            Some(_) => Known::No,
            None => Known::Unavailable,
        }
    }
}

async fn load(source: &str) -> Result<HashSet<String>> {
    let body = if source.starts_with("http://") || source.starts_with("https://") {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()?
            .get(source)
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await?
            .to_vec()
    } else {
        tokio::fs::read(source).await?
    };
    parse(&body)
}

/// The app ids in an `apps.json` (`{"apps": [{"id": …}, …]}`; every edition is its own app there).
pub fn parse(body: &[u8]) -> Result<HashSet<String>> {
    let v: serde_json::Value = serde_json::from_slice(body)?;
    let apps = v["apps"].as_array().context("no apps array")?;
    let ids: HashSet<String> = apps
        .iter()
        .filter_map(|a| a["id"].as_str().map(String::from))
        .collect();
    anyhow::ensure!(!ids.is_empty(), "no apps");
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_apps_json() {
        let ids = parse(br#"{"apps": [{"id": "md-docs"}, {"id": "halvsies"}], "developers": {}}"#)
            .unwrap();
        assert!(ids.contains("md-docs") && ids.contains("halvsies") && ids.len() == 2);
        assert!(parse(b"{}").is_err());
        assert!(parse(br#"{"apps": []}"#).is_err());
    }

    #[tokio::test]
    async fn knows_apps_from_a_file() {
        let dir = std::env::temp_dir().join(format!("xs-catalog-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("apps.json");
        std::fs::write(&file, br#"{"apps": [{"id": "md-docs"}]}"#).unwrap();
        let c = Catalog::new(Some(file.display().to_string()));
        assert_eq!(c.knows("md-docs").await, Known::Yes);
        assert_eq!(c.knows("made-up").await, Known::No);
        // a broken file later keeps the list that was loaded
        std::fs::write(&file, b"oops").unwrap();
        c.state.lock().await.tried = None;
        assert_eq!(c.knows("md-docs").await, Known::Yes);

        let missing = Catalog::new(Some(dir.join("nope.json").display().to_string()));
        assert_eq!(missing.knows("md-docs").await, Known::Unavailable);
        assert_eq!(Catalog::new(None).knows("x").await, Known::NoList);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
