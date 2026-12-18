//! Delta Chat login through deltachat-loginbot (github.com/deltachat-bot/deltachat-loginbot), an
//! OAuth2 provider: people scan a QR code (or tap a link) with Delta Chat, the bot verifies their key
//! with SecureJoin and sends the browser back with a code.
//!
//! The identity is the OpenPGP key fingerprint the bot returns (`info.id`), not an email address, so a
//! Delta Chat profile that uses several relays is still one person here.

use super::{Browser, Flow, Q, S, fail, finish, parse_return, take_pending};
use crate::db::Profile;
use crate::limits::ClientIp;
use anyhow::{Context, Result, bail};
use axum::extract::Query;
use axum::http::HeaderMap;
use axum::response::Response;
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

fn callback_url(st: &crate::AppState) -> String {
    format!("{}/auth/deltachat/callback", st.cfg.base_url())
}

/// GET /auth/deltachat: on to the loginbot's page with the QR code.
pub async fn start(st: S, ip: ClientIp, headers: HeaderMap, q: Q) -> Response {
    let ret = parse_return(&st, &q);
    let Some(dc) = st.cfg.deltachat.as_ref() else {
        return fail(&ret, "Delta Chat login isn't set up on this server yet.");
    };
    if !super::allowed(&st, ip) {
        return super::too_many();
    }
    // The loginbot sends the same browser back (its page waits for the scan and then redirects), so
    // the login can be tied to this browser like a Fediverse one.
    let browser = Browser::of(&headers);
    let state = st.logins.put(Flow::DeltaChat, ret, &browser);
    browser.redirect(
        &st,
        &format!(
            "{}/authorize?response_type=code&client_id={}&redirect_uri={}&state={state}",
            dc.url,
            super::urlencode(&dc.client_id),
            super::urlencode(&callback_url(&st))
        ),
    )
}

#[derive(Deserialize)]
pub struct Callback {
    state: Option<String>,
    code: Option<String>,
}

/// GET /auth/deltachat/callback?code=…&state=…
pub async fn callback(st: S, headers: HeaderMap, Query(cb): Query<Callback>) -> Response {
    let p = match take_pending(&st, cb.state.as_deref().unwrap_or(""), &headers) {
        Ok(p) => p,
        Err(res) => return res,
    };
    if !matches!(p.flow, Flow::DeltaChat) {
        return fail(&p.ret, "Wrong sign-in.");
    }
    let Some(code) = cb.code else {
        return fail(&p.ret, "Sign-in was cancelled.");
    };
    match fingerprint(&st, &code).await {
        Ok((fpr, name)) => {
            let identity = format!("dc:{fpr}");
            finish(
                &st,
                &Profile {
                    identity: &identity,
                    name: &name,
                    instance: "deltachat",
                    account_created_at: None,
                    post_count: None,
                },
                &p.ret,
            )
        }
        Err(e) => fail(&p.ret, &format!("Delta Chat sign-in didn't work: {e}")),
    }
}

/// Swap the code for the key fingerprint and the profile name.
async fn fingerprint(st: &crate::AppState, code: &str) -> Result<(String, String)> {
    let dc = st.cfg.deltachat.as_ref().context("not configured")?;
    let res = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?
        .post(format!("{}/token", dc.url))
        .basic_auth(&dc.client_id, Some(&dc.client_secret))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &callback_url(st)),
        ])
        .send()
        .await?;
    let status = res.status();
    let v = super::net::json(res).await.unwrap_or_default();
    if !status.is_success() {
        bail!("{}", v["error"].as_str().unwrap_or(status.as_str()));
    }
    parse_token(&v)
}

pub fn parse_token(v: &Value) -> Result<(String, String)> {
    let fpr = v["info"]["id"]
        .as_str()
        .context("no key fingerprint in the answer")?
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_ascii_uppercase();
    // an OpenPGP v4 fingerprint is 40 hex digits, v6 is 64
    if !(fpr.len() == 40 || fpr.len() == 64) || !fpr.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("the answer has no key fingerprint");
    }
    let name: String = v["info"]["username"]
        .as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    let name = if name.trim().is_empty() {
        format!("Delta Chat {}", &fpr[..8])
    } else {
        name.trim().to_string()
    };
    Ok((fpr, name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn identity_is_the_fingerprint() {
        let v = json!({ "access_token": "x", "info": { "id": "0123456789abcdef0123456789abcdef01234567", "username": "Ann", "email": "0123@shadow.example" } });
        assert_eq!(
            parse_token(&v).unwrap(),
            (
                "0123456789ABCDEF0123456789ABCDEF01234567".into(),
                "Ann".into()
            )
        );
        // a legacy answer with only an email address is refused rather than keyed by the address
        assert!(parse_token(&json!({ "info": { "email": "ann@relay.example" } })).is_err());
        assert!(parse_token(&json!({ "info": { "id": "ann@relay.example" } })).is_err());
        let anon =
            json!({ "info": { "id": "0123456789abcdef0123456789abcdef01234567", "username": "" } });
        assert_eq!(parse_token(&anon).unwrap().1, "Delta Chat 01234567");
    }
}
