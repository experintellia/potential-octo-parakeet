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
  role_from_config INTEGER NOT NULL DEFAULT 0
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
