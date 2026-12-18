//! Signing in: identity only, no passwords and no long-lived tokens from other servers are kept.
//!
//! - **Fediverse** (`fediverse.rs`): Mastodon-compatible servers (Mastodon, Pleroma/Akkoma,
//!   GoToSocial, Pixelfed, …) through OAuth with an app registered on the fly per server, and
//!   Misskey forks (Misskey, Sharkey, Firefish, …) through MiAuth. Identity `fedi:@name@server`.
//! - **Delta Chat** (`deltachat.rs`): through a deltachat-loginbot, which is an OAuth2 provider.
//!   Identity `dc:<OpenPGP fingerprint>`, so a profile with several relays is still one person.
//!
//! A login started from the store returns to the store with a store token in the URL fragment
//! (fragments never reach a server log or a Referer). A login started on this service's own pages
//! sets a cookie instead.

pub mod deltachat;
pub mod fediverse;
pub mod net;

use crate::AppState;
use crate::auth;
use crate::db::{Profile, Role};
use crate::limits::ClientIp;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Redirect, Response};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long someone has to finish a login on the other server.
const PENDING_TTL: Duration = Duration::from_secs(15 * 60);

/// A random value that ties a login to the browser that started it (login CSRF): set when a login
/// starts, and the callback only finishes a login whose value matches. Without it, someone could send
/// a victim the callback link of their own login and so sign the victim in to the attacker's account.
/// SameSite=Lax is enough: the callback is a top-level GET navigation coming back from the other server.
const BROWSER_COOKIE: &str = "xs_login";

/// Where to go after signing in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Return {
    /// A store page (an allowed origin): gets a store token in the fragment.
    Store(String),
    /// A path on this service: gets a cookie.
    Page(String),
}

#[derive(Clone, Debug)]
pub enum Flow {
    Mastodon {
        instance: net::Instance,
        client_id: String,
        client_secret: String,
        redirect_uri: String,
        scope: &'static str,
    },
    Misskey {
        instance: net::Instance,
    },
    DeltaChat,
}

#[derive(Clone, Debug)]
pub struct Pending {
    pub flow: Flow,
    pub ret: Return,
    /// The browser that started this login (see BROWSER_COOKIE).
    browser: String,
    at: Instant,
}

/// Logins in progress, by their `state` (or MiAuth session). In memory: a restart only means
/// someone in the middle of signing in has to start again.
#[derive(Default)]
pub struct PendingLogins(Mutex<HashMap<String, Pending>>);

impl PendingLogins {
    pub fn put(&self, flow: Flow, ret: Return, browser: &Browser) -> String {
        let key = auth::random_token();
        let mut m = self.0.lock().unwrap();
        m.retain(|_, p| p.at.elapsed() < PENDING_TTL);
        m.insert(
            key.clone(),
            Pending {
                flow,
                ret,
                browser: browser.0.clone(),
                at: Instant::now(),
            },
        );
        key
    }

    /// Each pending login can be finished once.
    pub fn take(&self, key: &str) -> Option<Pending> {
        let p = self.0.lock().unwrap().remove(key)?;
        (p.at.elapsed() < PENDING_TTL).then_some(p)
    }
}

/// The browser a login is started in: its BROWSER_COOKIE value, or a new one.
pub struct Browser(String);

impl Browser {
    /// Keeps the value the browser already has, so logins in two tabs at once both work.
    pub fn of(headers: &HeaderMap) -> Self {
        match auth::cookie(headers, BROWSER_COOKIE) {
            Some(v) if v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()) => Browser(v),
            _ => Browser(auth::random_token()),
        }
    }

    /// The Set-Cookie value, with a fresh expiry, to send along with the redirect to the other server.
    pub fn cookie(&self, st: &AppState) -> HeaderValue {
        let secure = if st.cfg.secure_cookies() {
            "; Secure"
        } else {
            ""
        };
        HeaderValue::from_str(&format!(
            "{BROWSER_COOKIE}={}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age={}{secure}",
            self.0,
            PENDING_TTL.as_secs()
        ))
        .expect("hex is a valid header value")
    }

    /// Redirect to the other server, remembering this browser.
    pub fn redirect(&self, st: &AppState, to: &str) -> Response {
        ([(header::SET_COOKIE, self.cookie(st))], Redirect::to(to)).into_response()
    }
}

/// The pending login `key`, if it was started in this browser. Otherwise the response to send.
pub fn take_pending(st: &AppState, key: &str, headers: &HeaderMap) -> Result<Pending, Response> {
    let Some(p) = st.logins.take(key) else {
        return Err(fail(
            &Return::Page("/".into()),
            "That sign-in link expired. Please start again.",
        ));
    };
    let mine = auth::cookie(headers, BROWSER_COOKIE)
        .is_some_and(|c| auth::hash(&c) == auth::hash(&p.browser));
    if !mine {
        // not the ret of this login: whoever sent the link chose it
        return Err(fail(
            &Return::Page("/".into()),
            "That sign-in was started in another browser. Please start again here.",
        ));
    }
    Ok(p)
}

#[derive(Deserialize)]
pub struct StartQuery {
    /// A store page to come back to (must be on an origin in XDCSTORE_STORE_ORIGINS).
    pub return_to: Option<String>,
    /// Or a path on this service, e.g. /moderate.
    pub next: Option<String>,
    /// Fediverse only: the server, as people type it.
    pub instance: Option<String>,
}

/// Where a login may return to. Anything not allowed falls back to this service's start page.
pub fn parse_return(st: &AppState, q: &StartQuery) -> Return {
    if let Some(r) = q.return_to.as_deref()
        && let Ok(mut u) = reqwest::Url::parse(r)
        && st
            .cfg
            .store_origins
            .contains(&u.origin().ascii_serialization())
    {
        u.set_fragment(None);
        return Return::Store(u.to_string());
    }
    Return::Page(
        q.next
            .as_deref()
            .and_then(local_path)
            .unwrap_or("/")
            .to_string(),
    )
}

/// `next` if it is a path on this service, else None. Strict, because browsers are lenient with
/// `Location`: they drop tabs and newlines and read `\` as `/`, so `/\t/evil.example` or
/// `/\\evil.example` would leave the site. Only printable ASCII without `\` is allowed, the path
/// must start with a single `/`, and it must still be on this origin once resolved.
pub fn local_path(n: &str) -> Option<&str> {
    let printable = n.bytes().all(|b| (0x21..=0x7e).contains(&b) && b != b'\\');
    if !printable || !n.starts_with('/') || n.starts_with("//") {
        return None;
    }
    let base = reqwest::Url::parse("http://service.invalid/").ok()?;
    let u = base.join(n).ok()?;
    (u.origin() == base.origin()).then_some(n)
}

/// Send someone back with an error to show.
pub fn fail(ret: &Return, msg: &str) -> Response {
    tracing::info!("login failed: {msg}");
    let enc = urlencode(msg);
    match ret {
        Return::Store(u) => Redirect::to(&format!("{u}#xs_error={enc}")).into_response(),
        Return::Page(p) => {
            Redirect::to(&format!("/login?error={enc}&next={}", urlencode(p))).into_response()
        }
    }
}

pub fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// The end of every login: remember the person, then start a session of the right kind.
pub fn finish(st: &AppState, p: &Profile, ret: &Return) -> Response {
    let role = st.cfg.configured_role(p.identity).unwrap_or(Role::User);
    let user = match st.db.login_user(p, role) {
        Ok(u) => u,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    tracing::info!("signed in: {} ({})", user.identity, user.role.as_str());
    match ret {
        Return::Store(url) => match auth::start_store_session(st, &user) {
            Ok(token) => Redirect::to(&format!("{url}#xs_token={token}")).into_response(),
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        },
        Return::Page(path) => match auth::start_session(st, &user) {
            Ok(cookie) => {
                let to = if path == "/" {
                    home_for(user.role)
                } else {
                    path.as_str()
                };
                ([(header::SET_COOKIE, cookie)], Redirect::to(to)).into_response()
            }
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        },
    }
}

/// This service's start page for a role.
pub fn home_for(role: Role) -> &'static str {
    match role {
        Role::Reviewer => "/review",
        Role::Moderator => "/moderate",
        Role::User => "/account",
    }
}

/// Rate limit for starting logins: each start may register an app on someone's server or open a
/// Delta Chat login, so it isn't free for others either.
pub fn allowed(st: &AppState, ip: ClientIp) -> bool {
    st.limits.login_starts.take(ip.0)
}

pub fn too_many() -> Response {
    (
        StatusCode::TOO_MANY_REQUESTS,
        [(header::RETRY_AFTER, "900")],
        "Too many sign-ins from here. Try again in 15 minutes.",
    )
        .into_response()
}

pub type Q = Query<StartQuery>;
pub type S = State<Arc<AppState>>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_logins_finish_once() {
        let p = PendingLogins::default();
        let b = Browser(auth::random_token());
        let k = p.put(Flow::DeltaChat, Return::Page("/".into()), &b);
        assert!(p.take(&k).is_some());
        assert!(p.take(&k).is_none());
        assert!(p.take("nope").is_none());
    }

    #[test]
    fn next_is_a_local_path_only() {
        for ok in ["/", "/account", "/moderate?x=1#y", "/review/12", "/a%2Fb"] {
            assert_eq!(local_path(ok), Some(ok), "{ok}");
        }
        for bad in [
            "//evil.example/x",
            "/\t/evil.example/x",
            "/\t//evil.example/x",
            "/\n/evil.example/x",
            "/\r\n/evil.example",
            "/\\evil.example/x",
            "/\\/evil.example",
            "\\/evil.example",
            "/ /evil.example",
            "/\u{0}/evil.example",
            "https://evil.example/",
            "evil.example",
            "",
            "/é",
        ] {
            assert_eq!(local_path(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn encodes() {
        assert_eq!(urlencode("a b/ü"), "a%20b%2F%C3%BC");
    }
}
