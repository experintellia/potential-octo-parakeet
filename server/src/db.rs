//! SQLite storage. One file, no server. People, sessions, review decisions and the OAuth apps this
//! service registered on Fediverse servers; ratings and reviews join them (see issue #24 for the order).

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
    /// Where the account lives: a Fediverse domain, or "deltachat".
    pub instance: String,
    /// When the account was created on its server (Unix time), if the server says.
    pub account_created_at: Option<i64>,
    /// Posts on its server at the last login, if the server says.
    pub post_count: Option<i64>,
}

/// What a login found out about someone. Only identity, no passwords and no tokens are kept.
pub struct Profile<'a> {
    pub identity: &'a str,
    pub name: &'a str,
    pub instance: &'a str,
    pub account_created_at: Option<i64>,
    pub post_count: Option<i64>,
}

/// A session is either a browser cookie on this service (review and moderation pages), or a token the
/// static store keeps and sends as `Authorization: Bearer` (rating and reviewing).
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    Cookie,
    Store,
}

const USER_COLS: &str =
    "u.id, u.identity, u.name, u.role, u.instance, u.account_created_at, u.post_count";

fn user_row(r: &rusqlite::Row) -> rusqlite::Result<User> {
    Ok(User {
        id: r.get(0)?,
        identity: r.get(1)?,
        name: r.get(2)?,
        role: Role::parse(&r.get::<_, String>(3)?),
        instance: r.get(4)?,
        account_created_at: r.get(5)?,
        post_count: r.get(6)?,
    })
}

pub struct Db(Mutex<Connection>);

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  identity TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'moderator', 'reviewer')),
  instance TEXT NOT NULL DEFAULT '',
  account_created_at INTEGER,
  post_count INTEGER,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  -- 1 while the role comes from XDCSTORE_REVIEWERS / _MODERATORS, so taking someone off those lists
  -- takes the role away again; 0 for roles given in the moderation UI, which stay.
  role_from_config INTEGER NOT NULL DEFAULT 0,
  -- show the Fediverse handle next to published reviews; off by default (moderators always see it)
  show_handle INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'cookie' CHECK (kind IN ('cookie', 'store')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
-- OAuth apps this service registered on Mastodon-compatible servers, one per server and callback URL.
CREATE TABLE IF NOT EXISTS fedi_apps (
  instance TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (instance, redirect_uri)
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
-- One star rating per account per app. Next to the stars it keeps what was known about the account when
-- it voted (its server, and its age and post count as of its latest sign-in), so spam can be weighed
-- later. No IP addresses.
CREATE TABLE IF NOT EXISTS ratings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  instance TEXT NOT NULL,
  account_created_at INTEGER,
  post_count INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, app_id)
);
CREATE INDEX IF NOT EXISTS ratings_app ON ratings(app_id);
-- Written reviews, one per account per app. Nothing is public until a moderator approved it; editing
-- sends it back to the queue.
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reason TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  moderated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  moderated_at INTEGER,
  UNIQUE (user_id, app_id)
);
CREATE INDEX IF NOT EXISTS reviews_status ON reviews(status, updated_at);
-- Helpful votes on published reviews, one per reader. Also a trust signal: real people interact.
CREATE TABLE IF NOT EXISTS helpful (
  review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (review_id, user_id)
);
-- Reports of published reviews by readers. Open (resolved_at NULL) until a moderator decided on the
-- review again; resolved_at is then that decision's moderated_at, so Undo can reopen them. Editing the
-- review deletes its reports: they were about the old text.
CREATE TABLE IF NOT EXISTS reports (
  review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  PRIMARY KEY (review_id, user_id)
);
";

fn kind_str(k: SessionKind) -> &'static str {
    match k {
        SessionKind::Cookie => "cookie",
        SessionKind::Store => "store",
    }
}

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

/// Columns added after a table was first created: (table, column, definition). CREATE TABLE IF NOT
/// EXISTS leaves an existing table as it is, so a database from an older version gets them here.
const ADDED_COLUMNS: &[(&str, &str, &str)] = &[
    ("users", "instance", "TEXT NOT NULL DEFAULT ''"),
    ("users", "account_created_at", "INTEGER"),
    ("users", "post_count", "INTEGER"),
    ("users", "last_login_at", "INTEGER"),
    ("users", "role_from_config", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "show_handle", "INTEGER NOT NULL DEFAULT 0"),
    ("reports", "resolved_at", "INTEGER"),
    // sessions from before store tokens were all cookie sessions
    ("sessions", "kind", "TEXT NOT NULL DEFAULT 'cookie'"),
];

fn migrate(c: &Connection) -> Result<()> {
    for (table, col, def) in ADDED_COLUMNS {
        let has: bool = c.query_row(
            &format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?1"),
            [col],
            |r| r.get::<_, i64>(0).map(|n| n > 0),
        )?;
        if !has {
            c.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {def}"))?;
        }
    }
    Ok(())
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
        Self::init(conn)
    }

    pub fn memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(SCHEMA)?;
        migrate(&conn)?;
        Ok(Db(Mutex::new(conn)))
    }

    /// Find or create the user for a login identity, and refresh what the login told us.
    /// `role` is the role configuration gives them ("user" if none). It replaces the stored role; when
    /// configuration gives none, a role that came from configuration is taken away and a role given
    /// with `set_role` stays. Logging in never raises a role by itself.
    pub fn upsert_user(&self, identity: &str, name: &str, role: Role) -> Result<User> {
        self.login_user(
            &Profile {
                identity,
                name,
                instance: identity.split('@').next_back().unwrap_or(""),
                account_created_at: None,
                post_count: None,
            },
            role,
        )
    }

    pub fn login_user(&self, p: &Profile, role: Role) -> Result<User> {
        let c = self.0.lock().unwrap();
        c.execute(
            "INSERT INTO users (identity, name, role, instance, account_created_at, post_count, created_at, last_login_at, role_from_config)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8)
             ON CONFLICT(identity) DO UPDATE SET name = excluded.name, instance = excluded.instance,
               account_created_at = COALESCE(excluded.account_created_at, users.account_created_at),
               post_count = COALESCE(excluded.post_count, users.post_count),
               last_login_at = excluded.last_login_at,
               role = CASE WHEN excluded.role != 'user' THEN excluded.role
                           WHEN users.role_from_config = 1 THEN 'user'
                           ELSE users.role END,
               role_from_config = excluded.role_from_config",
            params![p.identity, p.name, role.as_str(), p.instance, p.account_created_at, p.post_count, now(), role != Role::User],
        )?;
        Ok(c.query_row(
            &format!("SELECT {USER_COLS} FROM users u WHERE u.identity = ?1"),
            [p.identity],
            user_row,
        )?)
    }

    pub fn user(&self, id: i64) -> Result<Option<User>> {
        let c = self.0.lock().unwrap();
        Ok(c.query_row(
            &format!("SELECT {USER_COLS} FROM users u WHERE u.id = ?1"),
            [id],
            user_row,
        )
        .optional()?)
    }

    /// People with a role, then everyone else matching `q` (name or identity), newest login first.
    pub fn users(&self, q: &str, limit: i64) -> Result<Vec<User>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare(&format!(
            "SELECT {USER_COLS} FROM users u
             WHERE (?1 = '' AND u.role != 'user') OR (?1 != '' AND (u.name LIKE '%' || ?1 || '%' OR u.identity LIKE '%' || ?1 || '%'))
             ORDER BY u.role = 'user', u.last_login_at DESC LIMIT ?2"
        ))?;
        let rows = st.query_map(params![q, limit], user_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Give someone a role by hand (moderation UI). It stays until changed again by hand; configuration
    /// still wins at their next login if it lists them.
    pub fn set_role(&self, user_id: i64, role: Role) -> Result<bool> {
        let n = self.0.lock().unwrap().execute(
            "UPDATE users SET role = ?1, role_from_config = 0 WHERE id = ?2",
            params![role.as_str(), user_id],
        )?;
        Ok(n == 1)
    }

    /// At startup: roles that came from configuration follow the configuration now, so taking someone
    /// off XDCSTORE_REVIEWERS / _MODERATORS ends their role right away, open sessions included.
    /// Returns how many people changed.
    pub fn apply_config_roles(&self, configured: impl Fn(&str) -> Option<Role>) -> Result<usize> {
        let c = self.0.lock().unwrap();
        let rows: Vec<(i64, String, String)> = c
            .prepare("SELECT id, identity, role FROM users WHERE role_from_config = 1")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut changed = 0;
        for (id, identity, role) in rows {
            let now = configured(&identity).unwrap_or(Role::User);
            if now.as_str() != role {
                c.execute(
                    "UPDATE users SET role = ?1, role_from_config = ?2 WHERE id = ?3",
                    params![now.as_str(), now != Role::User, id],
                )?;
                changed += 1;
            }
        }
        Ok(changed)
    }

    pub fn fedi_app(&self, instance: &str, redirect_uri: &str) -> Result<Option<(String, String)>> {
        let c = self.0.lock().unwrap();
        Ok(c.query_row(
            "SELECT client_id, client_secret FROM fedi_apps WHERE instance = ?1 AND redirect_uri = ?2",
            params![instance, redirect_uri],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
    }

    pub fn save_fedi_app(
        &self,
        instance: &str,
        redirect_uri: &str,
        id: &str,
        secret: &str,
    ) -> Result<()> {
        self.0.lock().unwrap().execute(
            "INSERT OR REPLACE INTO fedi_apps (instance, redirect_uri, client_id, client_secret, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![instance, redirect_uri, id, secret, now()],
        )?;
        Ok(())
    }

    pub fn create_session(
        &self,
        token_hash: &str,
        user_id: i64,
        kind: SessionKind,
        ttl_secs: i64,
    ) -> Result<()> {
        let c = self.0.lock().unwrap();
        c.execute("DELETE FROM sessions WHERE expires_at < ?1", [now()])?;
        c.execute(
            "INSERT INTO sessions (token_hash, user_id, kind, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![token_hash, user_id, kind_str(kind), now(), now() + ttl_secs],
        )?;
        Ok(())
    }

    pub fn session_user(&self, token_hash: &str, kind: SessionKind) -> Result<Option<User>> {
        let c = self.0.lock().unwrap();
        Ok(c.query_row(
            &format!(
                "SELECT {USER_COLS} FROM sessions s JOIN users u ON u.id = s.user_id
                 WHERE s.token_hash = ?1 AND s.kind = ?2 AND s.expires_at >= ?3"
            ),
            params![token_hash, kind_str(kind), now()],
            user_row,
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

/// One app's ratings, as the store shows them.
#[derive(Serialize, Default, Clone, PartialEq, Debug)]
pub struct Summary {
    pub count: i64,
    /// Rounded to one decimal.
    pub average: f64,
    /// How many gave 1, 2, 3, 4 and 5 stars.
    pub histogram: [i64; 5],
}

/// One vote with what was known about the account, for moderators (spam handling).
#[derive(Serialize)]
pub struct Vote {
    pub app_id: String,
    pub stars: i64,
    pub name: String,
    pub identity: String,
    pub instance: String,
    pub account_created_at: Option<i64>,
    pub post_count: Option<i64>,
    pub at: i64,
}

impl Db {
    /// Rate `app` (1 to 5 stars), replacing this person's earlier rating of it.
    pub fn rate(&self, user: &User, app: &str, stars: u8) -> Result<()> {
        self.0.lock().unwrap().execute(
            "INSERT INTO ratings (user_id, app_id, stars, instance, account_created_at, post_count, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(user_id, app_id) DO UPDATE SET stars = excluded.stars, instance = excluded.instance,
               account_created_at = excluded.account_created_at, post_count = excluded.post_count,
               updated_at = excluded.updated_at",
            params![user.id, app, stars, user.instance, user.account_created_at, user.post_count, now()],
        )?;
        Ok(())
    }

    /// Remove this person's rating of `app`. False if there was none.
    pub fn unrate(&self, user_id: i64, app: &str) -> Result<bool> {
        let n = self.0.lock().unwrap().execute(
            "DELETE FROM ratings WHERE user_id = ?1 AND app_id = ?2",
            params![user_id, app],
        )?;
        Ok(n > 0)
    }

    /// app id -> stars, for one person.
    pub fn my_ratings(&self, user_id: i64) -> Result<Vec<(String, i64)>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare(
            "SELECT app_id, stars FROM ratings WHERE user_id = ?1 ORDER BY updated_at DESC",
        )?;
        let rows = st.query_map([user_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Every rated app with its summary, sorted by app id. Every vote counts the same for now; weighting
    /// (account age, caps per server) comes later and only changes this function.
    pub fn summaries(&self) -> Result<Vec<(String, Summary)>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare(
            "SELECT app_id, stars, COUNT(*) FROM ratings GROUP BY app_id, stars ORDER BY app_id",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?;
        let mut out: Vec<(String, Summary)> = Vec::new();
        for row in rows {
            let (app, stars, n) = row?;
            if out.last().is_none_or(|(a, _)| *a != app) {
                out.push((app, Summary::default()));
            }
            let s = &mut out.last_mut().unwrap().1;
            s.histogram[(stars - 1) as usize] = n;
        }
        for (_, s) in &mut out {
            s.count = s.histogram.iter().sum();
            let total: i64 = s
                .histogram
                .iter()
                .enumerate()
                .map(|(i, n)| (i as i64 + 1) * n)
                .sum();
            s.average = (total as f64 / s.count as f64 * 10.0).round() / 10.0;
        }
        Ok(out)
    }

    /// The newest votes, for moderators.
    pub fn recent_votes(&self, limit: i64) -> Result<Vec<Vote>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare(
            "SELECT r.app_id, r.stars, u.name, u.identity, r.instance, r.account_created_at, r.post_count, r.updated_at
             FROM ratings r JOIN users u ON u.id = r.user_id ORDER BY r.updated_at DESC LIMIT ?1",
        )?;
        let rows = st.query_map([limit], |r| {
            Ok(Vote {
                app_id: r.get(0)?,
                stars: r.get(1)?,
                name: r.get(2)?,
                identity: r.get(3)?,
                instance: r.get(4)?,
                account_created_at: r.get(5)?,
                post_count: r.get(6)?,
                at: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

/// Why a moderator didn't publish a review. The author sees it.
pub const REJECT_REASONS: &[&str] = &["spam", "off-topic", "abusive", "personal-data", "other"];
/// Why a reader reports a published review.
pub const REPORT_REASONS: &[&str] = &["spam", "abusive", "off-topic", "personal-data", "other"];

/// Someone's own review, as they see it in the store.
#[derive(Serialize)]
pub struct MyReview {
    pub id: i64,
    pub app_id: String,
    pub body: String,
    pub stars: Option<i64>,
    pub status: String,
    pub reason: Option<String>,
    pub note: Option<String>,
    pub updated_at: i64,
}

/// A published review, as the static export has it.
#[derive(Serialize)]
pub struct PublicReview {
    pub id: i64,
    pub name: String,
    /// Empty unless the author chose to show it (and always for Delta Chat, which has none).
    pub handle: String,
    pub stars: Option<i64>,
    pub body: String,
    pub date: i64,
    /// How many readers found it helpful.
    pub helpful: i64,
}

/// A review in the moderation queue, with what helps to judge it.
#[derive(Serialize)]
pub struct QueuedReview {
    pub id: i64,
    pub app_id: String,
    pub body: String,
    pub stars: Option<i64>,
    pub status: String,
    pub reason: Option<String>,
    pub note: Option<String>,
    pub updated_at: i64,
    pub moderated_by: Option<String>,
    pub moderated_at: Option<i64>,
    pub author: Author,
    /// Readers who found it helpful.
    pub helpful: i64,
    /// Open reports: (reason, count).
    pub reports: Vec<(String, i64)>,
}

#[derive(Serialize)]
pub struct Author {
    pub id: i64,
    pub name: String,
    pub identity: String,
    pub instance: String,
    pub account_created_at: Option<i64>,
    pub post_count: Option<i64>,
    /// Their reviews here: all, published, not published.
    pub reviews: i64,
    pub approved: i64,
    pub rejected: i64,
    /// "Helpful" votes they gave on others' reviews (a sign of a real, reading person).
    pub helpful_given: i64,
}

/// What became of a moderator's decision.
#[derive(Debug, PartialEq, Eq)]
pub enum Moderated {
    /// Done; the review's status now.
    Done(&'static str),
    NotFound,
    /// The author edited it after the moderator loaded it (or, for Undo, someone else decided since).
    Changed,
    /// It's the moderator's own review.
    Own,
}

/// Which part of the queue.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Queue {
    Waiting,
    Reported,
    Decided,
}

pub fn clean_text(s: &str, max: usize) -> String {
    let t: String = s
        .replace("\r\n", "\n")
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect();
    // at most one empty line in a row
    let mut out = String::new();
    for line in t.trim().split('\n') {
        if line.trim().is_empty() && out.ends_with("\n\n") {
            continue;
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out.trim_end().chars().take(max).collect()
}

impl Db {
    /// Write or replace this person's review of `app`. It (again) waits for a moderator.
    /// Every edit moves updated_at forward (by a second at least), which moderators' decisions check.
    pub fn save_review(&self, user_id: i64, app: &str, body: &str) -> Result<i64> {
        let c = self.0.lock().unwrap();
        c.execute(
            "INSERT INTO reviews (user_id, app_id, body, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'pending', ?4, ?4)
             ON CONFLICT(user_id, app_id) DO UPDATE SET body = excluded.body, status = 'pending', reason = NULL,
               note = NULL, moderated_by = NULL, moderated_at = NULL,
               updated_at = MAX(excluded.updated_at, reviews.updated_at + 1)",
            params![user_id, app, body, now()],
        )?;
        let id: i64 = c.query_row(
            "SELECT id FROM reviews WHERE user_id = ?1 AND app_id = ?2",
            params![user_id, app],
            |r| r.get(0),
        )?;
        c.execute("DELETE FROM reports WHERE review_id = ?1", [id])?;
        Ok(id)
    }

    /// Delete this person's review of `app`. True if it was published (the export changes).
    pub fn delete_review(&self, user_id: i64, app: &str) -> Result<bool> {
        let c = self.0.lock().unwrap();
        let was: Option<String> = c
            .query_row(
                "SELECT status FROM reviews WHERE user_id = ?1 AND app_id = ?2",
                params![user_id, app],
                |r| r.get(0),
            )
            .optional()?;
        c.execute(
            "DELETE FROM reviews WHERE user_id = ?1 AND app_id = ?2",
            params![user_id, app],
        )?;
        Ok(was.as_deref() == Some("approved"))
    }

    pub fn my_reviews(&self, user_id: i64) -> Result<Vec<MyReview>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare(
            "SELECT v.id, v.app_id, v.body, r.stars, v.status, v.reason, v.note, v.updated_at FROM reviews v
             LEFT JOIN ratings r ON r.user_id = v.user_id AND r.app_id = v.app_id
             WHERE v.user_id = ?1 ORDER BY v.updated_at DESC",
        )?;
        let rows = st.query_map([user_id], |r| {
            Ok(MyReview {
                id: r.get(0)?,
                app_id: r.get(1)?,
                body: r.get(2)?,
                stars: r.get(3)?,
                status: r.get(4)?,
                reason: r.get(5)?,
                note: r.get(6)?,
                updated_at: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Published reviews of every app, newest first, for the export.
    pub fn public_reviews(&self) -> Result<Vec<(String, Vec<PublicReview>)>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare(
            "SELECT v.app_id, v.id, u.name, CASE WHEN u.show_handle = 1 THEN u.identity ELSE '' END, r.stars, v.body,
               v.updated_at, (SELECT COUNT(*) FROM helpful h WHERE h.review_id = v.id) AS n
             FROM reviews v
             JOIN users u ON u.id = v.user_id
             LEFT JOIN ratings r ON r.user_id = v.user_id AND r.app_id = v.app_id
             WHERE v.status = 'approved' ORDER BY v.app_id, n DESC, v.updated_at DESC",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                PublicReview {
                    id: r.get(1)?,
                    name: r.get(2)?,
                    handle: crate::auth::handle(&r.get::<_, String>(3)?),
                    stars: r.get(4)?,
                    body: r.get(5)?,
                    date: r.get(6)?,
                    helpful: r.get(7)?,
                },
            ))
        })?;
        let mut out: Vec<(String, Vec<PublicReview>)> = Vec::new();
        for row in rows {
            let (app, rev) = row?;
            match out.last_mut() {
                Some((a, list)) if *a == app => list.push(rev),
                _ => out.push((app, vec![rev])),
            }
        }
        Ok(out)
    }

    /// Reviews to moderate: waiting (oldest first), published with open reports, or decided (newest first).
    pub fn queue(&self, which: Queue, limit: i64) -> Result<Vec<QueuedReview>> {
        let c = self.0.lock().unwrap();
        let filter = match which {
            Queue::Waiting => "v.status = 'pending' ORDER BY v.updated_at ASC",
            Queue::Reported => {
                "v.status = 'approved' AND EXISTS (SELECT 1 FROM reports p WHERE p.review_id = v.id AND p.resolved_at IS NULL)
                 ORDER BY v.updated_at ASC"
            }
            Queue::Decided => "v.status != 'pending' ORDER BY v.moderated_at DESC",
        };
        let mut st = c.prepare(&format!(
            "SELECT v.id, v.app_id, v.body, r.stars, v.status, v.reason, v.note, v.updated_at, m.name, v.moderated_at,
               u.id, u.name, u.identity, u.instance, u.account_created_at, u.post_count,
               (SELECT COUNT(*) FROM reviews x WHERE x.user_id = u.id),
               (SELECT COUNT(*) FROM reviews x WHERE x.user_id = u.id AND x.status = 'approved'),
               (SELECT COUNT(*) FROM reviews x WHERE x.user_id = u.id AND x.status = 'rejected'),
               (SELECT COUNT(*) FROM helpful h WHERE h.user_id = u.id),
               (SELECT COUNT(*) FROM helpful h WHERE h.review_id = v.id)
             FROM reviews v JOIN users u ON u.id = v.user_id
             LEFT JOIN users m ON m.id = v.moderated_by
             LEFT JOIN ratings r ON r.user_id = v.user_id AND r.app_id = v.app_id
             WHERE {filter} LIMIT ?1"
        ))?;
        let mut list = st
            .query_map([limit], |r| {
                Ok(QueuedReview {
                    id: r.get(0)?,
                    app_id: r.get(1)?,
                    body: r.get(2)?,
                    stars: r.get(3)?,
                    status: r.get(4)?,
                    reason: r.get(5)?,
                    note: r.get(6)?,
                    updated_at: r.get(7)?,
                    moderated_by: r.get(8)?,
                    moderated_at: r.get(9)?,
                    author: Author {
                        id: r.get(10)?,
                        name: r.get(11)?,
                        identity: r.get(12)?,
                        instance: r.get(13)?,
                        account_created_at: r.get(14)?,
                        post_count: r.get(15)?,
                        reviews: r.get(16)?,
                        approved: r.get(17)?,
                        rejected: r.get(18)?,
                        helpful_given: r.get(19)?,
                    },
                    helpful: r.get(20)?,
                    reports: vec![],
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut rep = c.prepare(
            "SELECT reason, COUNT(*) FROM reports WHERE review_id = ?1 AND resolved_at IS NULL GROUP BY reason ORDER BY 2 DESC",
        )?;
        for q in &mut list {
            q.reports = rep
                .query_map([q.id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
        }
        Ok(list)
    }

    /// How many are waiting and how many published reviews have open reports.
    pub fn queue_counts(&self) -> Result<(i64, i64)> {
        let c = self.0.lock().unwrap();
        Ok(c.query_row(
            "SELECT (SELECT COUNT(*) FROM reviews WHERE status = 'pending'),
                    (SELECT COUNT(DISTINCT p.review_id) FROM reports p JOIN reviews v ON v.id = p.review_id
                     WHERE p.resolved_at IS NULL AND v.status = 'approved')",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    /// Publish or reject a review and close its open reports. `seen` is the updated_at the moderator
    /// looked at: if the author edited it since, nothing happens. Nobody decides on their own review.
    pub fn moderate(
        &self,
        id: i64,
        moderator: i64,
        seen: i64,
        approve: bool,
        reason: Option<&str>,
        note: Option<&str>,
    ) -> Result<Moderated> {
        let c = self.0.lock().unwrap();
        let Some((author, updated_at)) = c
            .query_row(
                "SELECT user_id, updated_at FROM reviews WHERE id = ?1",
                [id],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()?
        else {
            return Ok(Moderated::NotFound);
        };
        if author == moderator {
            return Ok(Moderated::Own);
        }
        if updated_at != seen {
            return Ok(Moderated::Changed);
        }
        let status = if approve { "approved" } else { "rejected" };
        let t = now();
        let n = c.execute(
            "UPDATE reviews SET status = ?1, reason = ?2, note = ?3, moderated_by = ?4, moderated_at = ?5
             WHERE id = ?6 AND updated_at = ?7",
            params![status, reason, note, moderator, t, id, seen],
        )?;
        if n == 0 {
            return Ok(Moderated::Changed);
        }
        c.execute(
            "UPDATE reports SET resolved_at = ?2 WHERE review_id = ?1 AND resolved_at IS NULL",
            params![id, t],
        )?;
        Ok(Moderated::Done(status))
    }

    /// Undo this moderator's last decision on a review: the reports it closed open again and the review
    /// is published again (back in "reported"); without such reports it waits for a moderator again.
    /// Changed if the author edited it or someone else decided since.
    pub fn reopen(&self, id: i64, moderator: i64, seen: i64) -> Result<Moderated> {
        let c = self.0.lock().unwrap();
        let Some((author, updated_at, by, at)) = c
            .query_row(
                "SELECT user_id, updated_at, moderated_by, moderated_at FROM reviews WHERE id = ?1",
                [id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, Option<i64>>(2)?,
                        r.get::<_, Option<i64>>(3)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(Moderated::NotFound);
        };
        if author == moderator {
            return Ok(Moderated::Own);
        }
        let (Some(at), true) = (at, updated_at == seen && by == Some(moderator)) else {
            return Ok(Moderated::Changed);
        };
        let reopened = c.execute(
            "UPDATE reports SET resolved_at = NULL WHERE review_id = ?1 AND resolved_at = ?2",
            params![id, at],
        )?;
        if reopened > 0 {
            c.execute(
                "UPDATE reviews SET status = 'approved', reason = NULL, note = NULL WHERE id = ?1",
                [id],
            )?;
            Ok(Moderated::Done("approved"))
        } else {
            c.execute(
                "UPDATE reviews SET status = 'pending', reason = NULL, note = NULL, moderated_by = NULL,
                   moderated_at = NULL WHERE id = ?1",
                [id],
            )?;
            Ok(Moderated::Done("pending"))
        }
    }

    pub fn show_handle(&self, user_id: i64) -> Result<bool> {
        let c = self.0.lock().unwrap();
        Ok(c.query_row(
            "SELECT show_handle = 1 FROM users WHERE id = ?1",
            [user_id],
            |r| r.get(0),
        )?)
    }

    pub fn set_show_handle(&self, user_id: i64, on: bool) -> Result<()> {
        self.0.lock().unwrap().execute(
            "UPDATE users SET show_handle = ?1 WHERE id = ?2",
            params![on as i64, user_id],
        )?;
        Ok(())
    }

    /// Mark a published review as helpful, or take that back. Not for your own review.
    /// Ok(false) if there is no such published review of someone else.
    pub fn set_helpful(&self, review_id: i64, user_id: i64, on: bool) -> Result<bool> {
        let c = self.0.lock().unwrap();
        let ok: bool = c
            .query_row(
                "SELECT status = 'approved' AND user_id != ?2 FROM reviews WHERE id = ?1",
                params![review_id, user_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(false);
        if !ok {
            return Ok(false);
        }
        if on {
            c.execute(
                "INSERT OR IGNORE INTO helpful (review_id, user_id, created_at) VALUES (?1, ?2, ?3)",
                params![review_id, user_id, now()],
            )?;
        } else {
            c.execute(
                "DELETE FROM helpful WHERE review_id = ?1 AND user_id = ?2",
                params![review_id, user_id],
            )?;
        }
        Ok(true)
    }

    /// The reviews this person found helpful.
    pub fn my_helpful(&self, user_id: i64) -> Result<Vec<i64>> {
        let c = self.0.lock().unwrap();
        let mut st = c.prepare("SELECT review_id FROM helpful WHERE user_id = ?1")?;
        let rows = st.query_map([user_id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// A reader reports a published review of someone else (once per reader). False if there is no
    /// such review. A report a moderator already decided on stays closed: reporting again only changes
    /// the reason of an open one, so one reader can't keep putting a kept review back in the queue.
    pub fn report(&self, review_id: i64, user_id: i64, reason: &str) -> Result<bool> {
        let c = self.0.lock().unwrap();
        let published: bool = c
            .query_row(
                "SELECT status = 'approved' AND user_id != ?2 FROM reviews WHERE id = ?1",
                params![review_id, user_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(false);
        if !published {
            return Ok(false);
        }
        c.execute(
            "INSERT INTO reports (review_id, user_id, reason, created_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(review_id, user_id) DO UPDATE SET reason = excluded.reason WHERE reports.resolved_at IS NULL",
            params![review_id, user_id, reason, now()],
        )?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_are_kept_on_login() {
        let db = Db::memory().unwrap();
        let u = db.upsert_user("dc:abc", "Ann", Role::User).unwrap();
        assert!(db.set_role(u.id, Role::Reviewer).unwrap());
        // a role given by hand stays when configuration gives none
        let u = db.upsert_user("dc:abc", "Ann B.", Role::User).unwrap();
        assert_eq!(u.role, Role::Reviewer);
        assert_eq!(u.name, "Ann B.");
    }

    #[test]
    fn configured_roles_can_be_taken_away() {
        let db = Db::memory().unwrap();
        let u = db.upsert_user("dc:abc", "Ann", Role::Reviewer).unwrap();
        assert_eq!(u.role, Role::Reviewer);
        // configuration changes take effect at the next login
        let u = db.upsert_user("dc:abc", "Ann", Role::Moderator).unwrap();
        assert_eq!(u.role, Role::Moderator);
        // off the list: back to a plain user
        let u = db.upsert_user("dc:abc", "Ann", Role::User).unwrap();
        assert_eq!(u.role, Role::User);
        // and a reviewer taking it away by hand works for a configured role until the next login
        let u = db.upsert_user("dc:abc", "Ann", Role::Moderator).unwrap();
        db.set_role(u.id, Role::User).unwrap();
        assert_eq!(db.user(u.id).unwrap().unwrap().role, Role::User);
    }

    #[test]
    fn config_roles_follow_the_config_at_startup() {
        let db = Db::memory().unwrap();
        let gone = db.upsert_user("dc:gone", "G", Role::Reviewer).unwrap();
        let kept = db.upsert_user("dc:kept", "K", Role::Moderator).unwrap();
        let by_hand = db.upsert_user("dc:hand", "H", Role::User).unwrap();
        db.set_role(by_hand.id, Role::Moderator).unwrap();
        db.create_session("s", gone.id, SessionKind::Cookie, 60)
            .unwrap();
        let n = db
            .apply_config_roles(|i| (i == "dc:kept").then_some(Role::Moderator))
            .unwrap();
        assert_eq!(n, 1);
        // the open session loses the role right away
        let u = db.session_user("s", SessionKind::Cookie).unwrap().unwrap();
        assert_eq!(u.role, Role::User);
        assert_eq!(db.user(kept.id).unwrap().unwrap().role, Role::Moderator);
        assert_eq!(db.user(by_hand.id).unwrap().unwrap().role, Role::Moderator);
    }

    #[test]
    fn older_databases_get_the_new_columns() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, identity TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
               role TEXT NOT NULL DEFAULT 'user', created_at INTEGER NOT NULL);
             CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
               created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
             INSERT INTO users (identity, name, role, created_at) VALUES ('dc:old', 'Old', 'reviewer', 1);
             INSERT INTO sessions VALUES ('old', 1, 1, 99999999999);",
        )
        .unwrap();
        let db = Db::init(c).unwrap();
        let u = db
            .session_user("old", SessionKind::Cookie)
            .unwrap()
            .unwrap();
        assert_eq!((u.identity.as_str(), u.role), ("dc:old", Role::Reviewer));
        db.upsert_user("dc:new", "New", Role::User).unwrap();
    }

    #[test]
    fn sessions_expire() {
        let db = Db::memory().unwrap();
        let u = db.upsert_user("x", "X", Role::User).unwrap();
        db.create_session("live", u.id, SessionKind::Cookie, 60)
            .unwrap();
        db.create_session("dead", u.id, SessionKind::Cookie, -1)
            .unwrap();
        db.create_session("store", u.id, SessionKind::Store, 60)
            .unwrap();
        assert!(
            db.session_user("live", SessionKind::Cookie)
                .unwrap()
                .is_some()
        );
        assert!(
            db.session_user("dead", SessionKind::Cookie)
                .unwrap()
                .is_none()
        );
        // a store token is not a cookie session and the other way round
        assert!(
            db.session_user("store", SessionKind::Cookie)
                .unwrap()
                .is_none()
        );
        assert!(
            db.session_user("live", SessionKind::Store)
                .unwrap()
                .is_none()
        );
        assert!(
            db.session_user("store", SessionKind::Store)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn one_rating_per_account_per_app() {
        let db = Db::memory().unwrap();
        let p = |id: &'static str| Profile {
            identity: id,
            name: id,
            instance: "fediverse.example",
            account_created_at: Some(1),
            post_count: Some(2),
        };
        let a = db.login_user(&p("a"), Role::User).unwrap();
        let b = db.login_user(&p("b"), Role::User).unwrap();
        db.rate(&a, "md-docs", 5).unwrap();
        db.rate(&a, "md-docs", 4).unwrap(); // replaces
        db.rate(&b, "md-docs", 1).unwrap();
        db.rate(&b, "halvsies", 3).unwrap();
        let s = db.summaries().unwrap();
        assert_eq!(s[0].0, "halvsies");
        assert_eq!(
            s[1],
            (
                "md-docs".into(),
                Summary {
                    count: 2,
                    average: 2.5,
                    histogram: [1, 0, 0, 1, 0]
                }
            )
        );
        assert!(db.unrate(b.id, "md-docs").unwrap());
        assert!(
            !db.unrate(b.id, "md-docs").unwrap(),
            "nothing left to remove"
        );
        assert_eq!(db.summaries().unwrap()[1].1.count, 1);
        let v = db.recent_votes(10).unwrap();
        assert_eq!(
            (v[0].instance.as_str(), v[0].post_count),
            ("fediverse.example", Some(2))
        );
    }

    #[test]
    fn reviews_wait_for_a_moderator() {
        let db = Db::memory().unwrap();
        let p = |id: &'static str| Profile {
            identity: id,
            name: id,
            instance: "fediverse.example",
            account_created_at: None,
            post_count: None,
        };
        let a = db
            .login_user(&p("fedi:@a@fediverse.example"), Role::User)
            .unwrap();
        let m = db.login_user(&p("m"), Role::Moderator).unwrap();
        let r = db.login_user(&p("r"), Role::User).unwrap();
        db.rate(&a, "md-docs", 5).unwrap();
        let id = db.save_review(a.id, "md-docs", "Great").unwrap();
        assert!(db.public_reviews().unwrap().is_empty());
        assert_eq!(db.queue_counts().unwrap(), (1, 0));
        assert!(
            !db.report(id, r.id, "spam").unwrap(),
            "can't report what isn't published"
        );
        let seen = |db: &Db| db.my_reviews(a.id).unwrap()[0].updated_at;
        assert_eq!(
            db.moderate(id, m.id, seen(&db), true, None, None).unwrap(),
            Moderated::Done("approved")
        );
        let pubs = db.public_reviews().unwrap();
        assert_eq!(
            (pubs[0].1[0].handle.as_str(), pubs[0].1[0].stars),
            ("", Some(5)),
            "the handle is private until the author shows it"
        );
        // the handle is private until the author shows it
        assert_eq!(pubs[0].1[0].handle, "");
        assert!(
            !db.set_helpful(id, a.id, true).unwrap(),
            "not your own review"
        );
        assert!(db.set_helpful(id, r.id, true).unwrap());
        assert!(db.set_helpful(id, r.id, true).unwrap()); // once per reader
        db.set_show_handle(a.id, true).unwrap();
        let pubs = db.public_reviews().unwrap();
        assert_eq!(
            (pubs[0].1[0].handle.as_str(), pubs[0].1[0].helpful),
            ("@a@fediverse.example", 1)
        );
        assert_eq!(db.my_helpful(r.id).unwrap(), vec![id]);
        assert!(db.report(id, r.id, "spam").unwrap());
        assert!(db.report(id, r.id, "abusive").unwrap()); // once per reader: replaces
        let rep = db.queue(Queue::Reported, 10).unwrap();
        assert_eq!(rep[0].reports, vec![("abusive".to_string(), 1)]);
        // keeping it closes the reports
        db.moderate(id, m.id, seen(&db), true, None, None).unwrap();
        assert_eq!(db.queue_counts().unwrap(), (0, 0));
        // and the same reader reporting again doesn't put it back
        assert!(db.report(id, r.id, "spam").unwrap());
        assert_eq!(db.queue_counts().unwrap(), (0, 0));
        // editing sends it back to the queue and takes it off the store
        db.save_review(a.id, "md-docs", "Great, but").unwrap();
        assert!(db.public_reviews().unwrap().is_empty());
        let w = db.queue(Queue::Waiting, 10).unwrap();
        assert_eq!((w[0].author.reviews, w[0].author.approved), (1, 0));
        db.moderate(id, m.id, seen(&db), false, Some("spam"), Some("links"))
            .unwrap();
        let mine = db.my_reviews(a.id).unwrap();
        assert_eq!(
            (mine[0].status.as_str(), mine[0].reason.as_deref()),
            ("rejected", Some("spam"))
        );
        assert!(!db.delete_review(a.id, "md-docs").unwrap());
    }

    #[test]
    fn decisions_check_what_the_moderator_saw() {
        let db = Db::memory().unwrap();
        let a = db
            .upsert_user("fedi:@a@fediverse.example", "A", Role::User)
            .unwrap();
        let m = db
            .upsert_user("fedi:@m@social.example", "M", Role::Moderator)
            .unwrap();
        let id = db.save_review(a.id, "md-docs", "First text").unwrap();
        let seen = db.my_reviews(a.id).unwrap()[0].updated_at;
        // the author edits it while the moderator is reading (in the same second, too)
        db.save_review(a.id, "md-docs", "Buy cheap pills").unwrap();
        assert_eq!(
            db.moderate(id, m.id, seen, true, None, None).unwrap(),
            Moderated::Changed
        );
        assert!(db.public_reviews().unwrap().is_empty());
        assert_eq!(
            db.moderate(id + 1, m.id, seen, true, None, None).unwrap(),
            Moderated::NotFound
        );
        // nobody moderates their own review
        let own = db
            .save_review(m.id, "md-docs", "My own app is great")
            .unwrap();
        let own_seen = db.my_reviews(m.id).unwrap()[0].updated_at;
        assert_eq!(
            db.moderate(own, m.id, own_seen, true, None, None).unwrap(),
            Moderated::Own
        );
        assert_eq!(db.my_reviews(m.id).unwrap()[0].status, "pending");
    }

    #[test]
    fn undo_puts_it_back_where_it_was() {
        let db = Db::memory().unwrap();
        let a = db
            .upsert_user("fedi:@a@fediverse.example", "A", Role::User)
            .unwrap();
        let m = db
            .upsert_user("fedi:@m@social.example", "M", Role::Moderator)
            .unwrap();
        let m2 = db
            .upsert_user("fedi:@n@social.example", "N", Role::Moderator)
            .unwrap();
        let r = db
            .upsert_user("fedi:@r@social.example", "R", Role::User)
            .unwrap();
        let id = db.save_review(a.id, "md-docs", "Great").unwrap();
        let seen = db.my_reviews(a.id).unwrap()[0].updated_at;
        // publish, undo: waiting again, not published
        db.moderate(id, m.id, seen, true, None, None).unwrap();
        assert_eq!(
            db.reopen(id, m2.id, seen).unwrap(),
            Moderated::Changed,
            "not their decision"
        );
        assert_eq!(
            db.reopen(id, m.id, seen).unwrap(),
            Moderated::Done("pending")
        );
        assert!(db.public_reviews().unwrap().is_empty());
        assert_eq!(db.queue_counts().unwrap(), (1, 0));
        // published and reported; taking it down and undoing that puts it back with its report
        db.moderate(id, m.id, seen, true, None, None).unwrap();
        assert!(!db.report(id, a.id, "spam").unwrap(), "not your own review");
        db.report(id, r.id, "spam").unwrap();
        db.moderate(id, m.id, seen, false, Some("spam"), None)
            .unwrap();
        assert_eq!(db.queue_counts().unwrap(), (0, 0));
        assert_eq!(
            db.reopen(id, m.id, seen).unwrap(),
            Moderated::Done("approved")
        );
        assert_eq!(db.queue_counts().unwrap(), (0, 1));
        assert_eq!(db.public_reviews().unwrap().len(), 1);
        let rep = db.queue(Queue::Reported, 10).unwrap();
        assert_eq!(rep[0].reports, vec![("spam".to_string(), 1)]);
        // an edit after the decision: undo refuses
        db.moderate(id, m.id, seen, true, None, None).unwrap();
        db.save_review(a.id, "md-docs", "Great!").unwrap();
        assert_eq!(db.reopen(id, m.id, seen).unwrap(), Moderated::Changed);
    }

    #[test]
    fn text_is_cleaned() {
        assert_eq!(clean_text("  a\r\n\n\n\nb\u{7}c  ", 100), "a\n\nbc");
        assert_eq!(clean_text("abcdef", 3), "abc");
    }

    #[test]
    fn login_keeps_what_the_server_said() {
        let db = Db::memory().unwrap();
        let p = Profile {
            identity: "fedi:@a@fediverse.example",
            name: "A",
            instance: "fediverse.example",
            account_created_at: Some(100),
            post_count: Some(5),
        };
        db.login_user(&p, Role::User).unwrap();
        // a later login that couldn't read the counts doesn't erase them
        let u = db
            .login_user(
                &Profile {
                    post_count: None,
                    ..p
                },
                Role::User,
            )
            .unwrap();
        assert_eq!(
            (u.instance.as_str(), u.account_created_at, u.post_count),
            ("fediverse.example", Some(100), Some(5))
        );
    }
}
