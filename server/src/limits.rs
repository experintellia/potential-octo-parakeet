//! In-memory rate limits (login attempts, anonymous submissions).
//!
//! Nothing here is written to disk: client addresses are only held in memory for the length of the
//! window and are forgotten on restart. That matches the plan in issue #24 to store no IP addresses.

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use std::collections::HashMap;
use std::convert::Infallible;
use std::hash::Hash;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Per-client event times, and all event times.
type Events<K> = (HashMap<K, Vec<Instant>>, Vec<Instant>);

/// At most `per_client` events per client and `total` events overall in any `window`. A client is an
/// IP address unless said otherwise (e.g. a domain, or a user id).
pub struct Limiter<K = IpAddr> {
    per_client: usize,
    total: usize,
    window: Duration,
    events: Mutex<Events<K>>,
}

impl<K: Hash + Eq> Limiter<K> {
    pub fn new(per_client: usize, total: usize, window: Duration) -> Self {
        Self {
            per_client,
            total,
            window,
            events: Mutex::default(),
        }
    }

    fn prune(&self, now: Instant, ev: &mut Events<K>) {
        let keep = |t: &Instant| now.duration_since(*t) < self.window;
        ev.1.retain(keep);
        ev.0.retain(|_, v| {
            v.retain(keep);
            !v.is_empty()
        });
    }

    /// True if `client` may do one more thing now. Doesn't count anything.
    pub fn allowed(&self, client: Option<&K>) -> bool {
        let now = Instant::now();
        let mut ev = self.events.lock().unwrap();
        self.prune(now, &mut ev);
        let mine = client.and_then(|c| ev.0.get(c)).map_or(0, Vec::len);
        ev.1.len() < self.total && mine < self.per_client
    }

    /// Count one event for `client`.
    pub fn record(&self, client: Option<K>) {
        let now = Instant::now();
        let mut ev = self.events.lock().unwrap();
        ev.1.push(now);
        if let Some(c) = client {
            ev.0.entry(c).or_default().push(now);
        }
    }

    /// `allowed`, then `record` if it was.
    pub fn take(&self, client: Option<K>) -> bool {
        let ok = self.allowed(client.as_ref());
        if ok {
            self.record(client);
        }
        ok
    }
}

/// The client's address: the peer address, or with XDCSTORE_TRUST_PROXY=1 (behind a reverse proxy
/// that appends to X-Forwarded-For) the last address in that header. None when neither is known, in
/// which case only the overall limits apply.
pub struct ClientIp(pub Option<IpAddr>);

impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = Infallible;
    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip());
        if std::env::var("XDCSTORE_TRUST_PROXY").is_ok_and(|v| v == "1") {
            let forwarded = parts
                .headers
                .get_all("x-forwarded-for")
                .iter()
                .next_back()
                .and_then(|v| v.to_str().ok())
                // the proxy appends the address it saw; anything before it is what the client claims
                .and_then(|v| v.rsplit(',').next())
                .and_then(|s| s.trim().parse().ok());
            return Ok(ClientIp(forwarded.or(peer)));
        }
        Ok(ClientIp(peer))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn per_client_and_total() {
        let l: Limiter = Limiter::new(2, 3, Duration::from_secs(60));
        let a = Some("10.0.0.1".parse().unwrap());
        let b = Some("10.0.0.2".parse().unwrap());
        assert!(l.take(a));
        assert!(l.take(a));
        assert!(!l.take(a), "third from the same client");
        assert!(l.take(b));
        assert!(!l.take(b), "overall cap reached");
    }

    #[test]
    fn other_keys() {
        let l: Limiter<String> = Limiter::new(1, 10, Duration::from_secs(60));
        assert!(l.take(Some("evil.example".into())));
        assert!(!l.allowed(Some(&"evil.example".to_string())));
        assert!(l.allowed(Some(&"social.example".to_string())));
    }

    #[test]
    fn per_user() {
        let l: Limiter<i64> = Limiter::new(2, usize::MAX, Duration::from_secs(60));
        assert!(l.take(Some(1)) && l.take(Some(1)));
        assert!(!l.take(Some(1)));
        assert!(l.take(Some(2)));
    }
}
