//! SQLite storage. One file, no server. Tables for people and sessions now; ratings and reviews join
//! them later (see issue #24 for the order).

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;

/// What someone may do. One login for everybody; the role decides which tools they see.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Rates and reviews apps.
    User,
    /// Moderates written reviews.
    Moderator,
    /// Reviews app submissions in the store.
    Reviewer,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::User => "user",
            Role::Moderator => "moderator",
            Role::Reviewer => "reviewer",
        }
    }
    pub fn parse(s: &str) -> Role {
        match s {
            "moderator" => Role::Moderator,
            "reviewer" => Role::Reviewer,
            _ => Role::User,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct User {
    pub id: i64,
    /// Stable login identity, e.g. "dc:<openpgp fingerprint>" or "fedi:@name@instance".
    pub identity: String,
    pub name: String,
    pub role: Role,
}

pub struct Db(Mutex<Connection>);

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  identity TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'moderator', 'reviewer')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY,
  pr INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  app_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'request_changes')),
  screenshots TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_pr ON decisions(pr);
";

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[derive(Serialize)]
pub struct Decision {
    pub app_id: String,
    pub head_sha: String,
    pub decision: String,
    pub screenshots: serde_json::Value,
    pub note: String,
    pub by: String,
    pub at: i64,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Db(Mutex::new(conn)))
    }

    pub fn memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA)?;
        Ok(Db(Mutex::new(conn)))
    }

    /// Find or create the user for a login identity. A new user gets `role`; an existing one keeps theirs
    /// unless `role` is higher than "user" (roles are granted by configuration, not by logging in).
    pub fn upsert_user(&self, identity: &str, name: &str, role: Role) -> Result<User> {
        let c = self.0.lock().unwrap();
        c.execute(
            "INSERT INTO users (identity, name, role, created_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(identity) DO UPDATE SET name = excluded.name,
               role = CASE WHEN excluded.role = 'user' THEN users.role ELSE excluded.role END",
            params![identity, name, role.as_str(), now()],
        )?;
        Ok(c.query_row(
            "SELECT id, identity, name, role FROM users WHERE identity = ?1",
            [identity],
            |r| {
                Ok(User {
                    id: r.get(0)?,
                    identity: r.get(1)?,
                    name: r.get(2)?,
                    role: Role::parse(&r.get::<_, String>(3)?),
                })
            },
        )?)
    }

    pub fn create_session(&self, token_hash: &str, user_id: i64, ttl_secs: i64) -> Result<()> {
        let c = self.0.lock().unwrap();
        c.execute("DELETE FROM sessions WHERE expires_at < ?1", [now()])?;
        c.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
            params![token_hash, user_id, now(), now() + ttl_secs],
        )?;
        Ok(())
    }

    pub fn session_user(&self, token_hash: &str) -> Result<Option<User>> {
        let c = self.0.lock().unwrap();
        Ok(c.query_row(
            "SELECT u.id, u.identity, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = ?1 AND s.expires_at >= ?2",
            params![token_hash, now()],
            |r| Ok(User { id: r.get(0)?, identity: r.get(1)?, name: r.get(2)?, role: Role::parse(&r.get::<_, String>(3)?) }),
        )
        .optional()?)
    }

    pub fn delete_session(&self, token_hash: &str) -> Result<()> {
        self.0
            .lock()
            .unwrap()
            .execute("DELETE FROM sessions WHERE token_hash = ?1", [token_hash])?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_decision(
        &self,
        pr: u64,
        head_sha: &str,
        app_id: &str,
        user_id: i64,
        decision: &str,
        screenshots: &serde_json::Value,
        note: &str,
    ) -> Result<()> {
        self.0.lock().unwrap().execute(
            "INSERT INTO decisions (pr, head_sha, app_id, user_id, decision, screenshots, note, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![pr as i64, head_sha, app_id, user_id, decision, screenshots.to_string(), note, now()],
        )?;
        Ok(())
    }

    pub fn decisions(&self, pr: u64) -> Result<Vec<Decision>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare(
            "SELECT d.app_id, d.head_sha, d.decision, d.screenshots, d.note, u.name, d.created_at
             FROM decisions d JOIN users u ON u.id = d.user_id WHERE d.pr = ?1 ORDER BY d.id",
        )?;
        let rows = st.query_map([pr as i64], |r| {
            Ok(Decision {
                app_id: r.get(0)?,
                head_sha: r.get(1)?,
                decision: r.get(2)?,
                screenshots: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default(),
                note: r.get(4)?,
                by: r.get(5)?,
                at: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_are_kept_on_login() {
        let db = Db::memory().unwrap();
        let u = db.upsert_user("dc:abc", "Ann", Role::Reviewer).unwrap();
        assert_eq!(u.role, Role::Reviewer);
        // logging in again as a plain user doesn't take the role away
        let u = db.upsert_user("dc:abc", "Ann B.", Role::User).unwrap();
        assert_eq!(u.role, Role::Reviewer);
        assert_eq!(u.name, "Ann B.");
    }

    #[test]
    fn sessions_expire() {
        let db = Db::memory().unwrap();
        let u = db.upsert_user("x", "X", Role::User).unwrap();
        db.create_session("live", u.id, 60).unwrap();
        db.create_session("dead", u.id, -1).unwrap();
        assert!(db.session_user("live").unwrap().is_some());
        assert!(db.session_user("dead").unwrap().is_none());
    }
}
