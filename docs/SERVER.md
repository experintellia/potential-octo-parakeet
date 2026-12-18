# The service (`server/`)

> Status: first version. It runs login (Delta Chat, Fediverse), star ratings, written reviews with moderation and the review UI (issue #24).

One binary (Rust) with an SQLite file. Everything people *read* in the store stays static, so if the
service is down, browsing still works. The domain isn't decided yet, so nothing in the code assumes one:
the service runs on whatever host it is given. The examples below use `apps.slothful.chat` (store) and
`review.apps.slothful.chat` (this service); that's one option, not a decision.

## Run it

```sh
cd server
cargo build --release
XDCSTORE_PUBLIC_URL=https://review.apps.slothful.chat XDCSTORE_STORE_ORIGINS=https://apps.slothful.chat \
XDCSTORE_REVIEWERS=fedi:@you@your.server \
GITHUB_REPO=owner/catalog-repo GITHUB_APP_ID=123456 GITHUB_APP_PRIVATE_KEY_FILE=/etc/xdcstore/app.pem \
GITHUB_WEBHOOK_SECRET=... XDCSTORE_DATA=/var/lib/xdcstore \
./target/release/xdcstore
```

| variable | default | meaning |
|---|---|---|
| `XDCSTORE_LISTEN` | `127.0.0.1:8080` | put a reverse proxy with TLS in front (Caddy, nginx) |
| `XDCSTORE_PUBLIC_URL` | | e.g. `https://review.apps.slothful.chat`; with https, cookies are `Secure` |
| `XDCSTORE_DATA` | `data` | SQLite database and cached review bundles |
| `XDCSTORE_STORE_ORIGINS` | | comma-separated origins of the store; a login started there returns there with a store token |
| `XDCSTORE_REVIEWERS` | | comma-separated login identities that get the reviewer role, e.g. `dc:8A1D…` or `fedi:@simon@fediverse.example` |
| `XDCSTORE_MODERATORS` | | the same for the moderator role |
| `XDCSTORE_DELTACHAT_URL` | | base URL of a deltachat-loginbot; with `_CLIENT_ID` and `_CLIENT_SECRET` turns on Delta Chat login |
| `XDCSTORE_FEDIVERSE` | on | `0` turns Fediverse login off |
| `XDCSTORE_EXPORT_DIR` | `<data>/public` | where the static JSON (rating averages, published reviews) is written |
| `XDCSTORE_EXPORT_SECS` | `300` | how often to write it, when something changed |
| `XDCSTORE_EXPORT_HOOK` | | shell command run in the export folder after each export, e.g. an rsync or CDN upload; retried next round if it fails |
| `XDCSTORE_APPS` | `<first store origin>/apps.json` | the store's `apps.json` (URL or file path); only apps listed there can be rated. Unset with no store origin: any app id |
| `XDCSTORE_INSECURE_FEDIVERSE` | | tests only: Fediverse login over plain http to local mock servers |
| `XDCSTORE_FORGE` | `github` | which forge adapter: `github` or `local` |
| `XDCSTORE_MONACO_DIR` | | serve the code editor from here (`monaco-editor/min`) instead of jsDelivr |
| `XDCSTORE_LOCAL_DIR` | | for `local`: folder of review bundles, one per pull request number |
| `XDCSTORE_SUBMIT` | | `1` turns on `POST /api/submit` (uploads; the service opens the pull request) |
| `XDCSTORE_SUBMIT_ORIGINS` | store origins | comma-separated origins of store pages that may call it, e.g. `https://apps.slothful.chat` |
| `XDCSTORE_TRUST_PROXY` | | `1` behind a reverse proxy: take the client address for rate limits from `X-Forwarded-For` |
| `GITHUB_REPO`, `GITHUB_BRANCH` | `main` | the catalog repository |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` or `_FILE` | | the GitHub App |
| `GITHUB_WEBHOOK_SECRET` | | the app's webhook secret |
| `GITHUB_TOKEN` | | development only, instead of an app |

On a VPS (a small Hetzner one is plenty): a system user, the binary, a systemd unit with these variables
in an `EnvironmentFile`, and Caddy for TLS (`review.apps.slothful.chat { reverse_proxy 127.0.0.1:8080 }`).

Try it without GitHub: make a bundle with `node scripts/review/run.mjs --out /tmp/forge/1 --xdc app.xdc
catalog/app.json`, then run with `XDCSTORE_FORGE=local XDCSTORE_LOCAL_DIR=/tmp/forge`. Merges, comments
and commits are written to `/tmp/forge/actions.jsonl` instead, committed files to `branches/`, merged
ones to `main/`.

Rate limits (in memory only, nothing is stored): starting a sign-in, 20 per client and 2000 overall per
15 minutes; registering the app on a Fediverse server we haven't seen, 5 per client, 3 per domain and 500
overall per hour; uploads, 5 per client per hour and 50 overall per day.

## Login and roles

Nobody has a password here. People sign in with:

- **Delta Chat**, through a [deltachat-loginbot](https://github.com/deltachat-bot/deltachat-loginbot)
  (an OAuth2 provider; run one, or use one somebody runs for you). Its config gets
  `redirect_uri = <XDCSTORE_PUBLIC_URL>/auth/deltachat/callback`, and its `client_id` / `client_secret`
  go into `XDCSTORE_DELTACHAT_CLIENT_ID` / `_SECRET`. The identity is the OpenPGP key fingerprint
  (`dc:<fingerprint>`, from the bot's `info.id`), not an email address, so a profile with several relays
  is one person.
- **a Fediverse account**. The service asks the server what it runs (NodeInfo), then:
  - Mastodon, Pleroma/Akkoma, GoToSocial, Pixelfed and other Mastodon-API servers: OAuth. The app is
    registered on that server the first time someone from there signs in (`POST /api/v1/apps`, scope
    `read:accounts`) and kept in the `fedi_apps` table. The access token is used once to read the
    account, then revoked.
  - Misskey, Sharkey, Firefish, Iceshrimp and other forks: MiAuth with `read:account`.
  - Identity `fedi:@name@server`. The server name people type is checked: a public host name only,
    every address it resolves to must be public, and the request is pinned to that address, so the
    login can't be used to reach the service's own network. Redirects aren't followed.

Kept per person: name, identity, server, when the account was made and its post count (refreshed at
each login, for spam handling later). No passwords, no tokens from other servers, no IP addresses.

Sessions: this service's pages (review, moderation) use a cookie. The store is static and on another
origin, so a login started there returns to the store with a **store token** in the URL fragment
(fragments never reach a server log or a Referer header); the store keeps it in localStorage and sends
it as `Authorization: Bearer`. Staff tools only accept the cookie, so a store token can rate and review
but never review submissions or moderate.

Roles: **user** (everyone), **moderator** (written reviews), **reviewer** (app submissions, and
everything a moderator can do). Give them with `XDCSTORE_REVIEWERS` / `XDCSTORE_MODERATORS`; a role from
configuration is applied at each login and at startup, so taking someone off those lists (and restarting)
takes the role away again, open sessions included. A role given by hand (`set_role`) stays until changed
by hand; configuration wins for anyone it lists.

A login is tied to the browser that started it (an `xs_login` cookie, `Path=/auth`, 15 minutes), so
nobody can sign someone else in to their own account by sending them a callback link. Where to go
afterwards (`next`) must be a plain path on this service. Answers from Fediverse servers are read up to
256 kB, and new servers get an app registered at most 5 per client, 3 per domain and 500 overall per hour.

The store shows sign-in when its `<meta name="xdcstore-service">` names this service.

## Ratings and the static export

One star rating (1 to 5) per account per app of the store's `apps.json` (reloaded every 10 minutes);
rating again replaces it. Each vote also keeps what was known about the account when it voted: its
server, and when it was made and its post count as of its latest sign-in (they are read at sign-in, not
at each vote). No IP addresses.
Every vote counts the same for now; weighting and caps per server come later and only change
`Db::summaries`. Moderators can read the raw votes at `GET /api/moderation/votes`.

The store never asks the service for averages. Every few minutes, when something changed, the service
writes `ratings.json` into the export folder (`generated_at` only changes when the numbers do):

```json
{ "generated_at": 1797600000, "apps": { "md-docs": { "count": 2, "average": 3.0, "histogram": [0, 1, 0, 1, 0] } } }
```

Put that folder on the CDN (with `XDCSTORE_EXPORT_HOOK`), or let the CDN fetch it from `/public/` on the
service (served with `Access-Control-Allow-Origin: *`). The store reads it from
`<meta name="xdcstore-public">`, or from `<service>/public` when that meta tag is empty. If the service
is down, the store still shows the last averages; only rating stops working.

API for the store (bearer token): `GET /api/ratings/mine`, `PUT /api/ratings/{app}` with
`{"stars": 1..5}` (404 for an app that isn't in the store), `DELETE /api/ratings/{app}`. 200 rating
changes (including removals) per person per hour.

## Written reviews and moderation

Someone writes a review together with their stars (`PUT /api/reviews/{app}` with `{"stars", "body"}`,
up to 2000 characters, 20 per person per day). Nothing is public until a moderator published it; editing
sends it back to the queue and off the store. Readers can report a published review
(`POST /api/reviews/{id}/report`, reasons spam / abusive / off-topic / personal-data / other), which puts
it in front of a moderator again (not your own review; reporting again after a moderator kept it doesn't
reopen it, an edit clears its reports). Authors see the status of their reviews (`GET /api/reviews/mine`) and,
when one wasn't published, the reason and the moderator's note.

Published reviews go into the export as `reviews/<app>.json` (name, stars, text, date, helpful count),
most helpful first, and `ratings.json` gets a `reviews` count per app so the store only fetches files
that exist. The Fediverse handle is only exported when its owner turned on "Show my handle on my
reviews" in the store's profile (`PUT /api/me {"show_handle": true}`, off by default); moderators always
see it. Delta Chat accounts have no handle, only a name, and the key fingerprint is never shown.

Readers can mark a published review as helpful, once each and not their own
(`POST /api/reviews/{id}/helpful {"on": bool}`, `GET /api/helpful/mine`). Each vote is kept with who and
when; moderators see how many helpful votes an author gave, as one more sign of a real person.
Replies from developers are an idea for later and not built.

The moderation page is `/moderate` (moderators and reviewers, cookie sign-in):
- **Waiting**: new and edited reviews, oldest first. Each shows the stars, the app, the text and the
  author: server, account age, post count and their earlier reviews here, with young accounts, few posts
  and earlier rejections highlighted. Publish, or don't publish with a reason and an optional note.
- **Reported**: published reviews with open reports. Keep published (closes the reports) or take down.
- **Decided**: everything decided, newest first, to change a decision.
- Decisions (`POST /api/moderation/reviews/{id}` with `{"action": "approve"|"reject"|"reopen",
  "updated_at", "reason"?, "note"?}`) carry the review's `updated_at` as the moderator saw it and fail
  with 409 if the author edited it since. Nobody decides on their own review (403). `reopen` is Undo:
  it reopens the reports the moderator's last decision closed and publishes the review again, or else
  puts it back in Waiting. `GET /api/moderation/queue?limit=0` returns just the counts.
- **Votes**: the newest star ratings with what was known about each account, and votes per server.
- **People** (reviewers only): give and take the moderator and reviewer roles. Nobody can change their
  own role. A role from `XDCSTORE_REVIEWERS` / `XDCSTORE_MODERATORS` comes back at the next sign-in; the
  answer then has `configured_role` and the page says so.

## Forges are adapters

All forge access goes through the `Forge` trait (`server/src/forge/mod.rs`): list submissions, read a pull
request and its review bundle, open/update/comment on/merge a pull request, commit to a branch, create,
merge and delete branches, read a file, verify webhooks.
It is an interface on purpose, so people can write an adapter for their forge or extend it. Only GitHub
(and `local` for development) exist today; Forgejo/Gitea with a bot token and GitLab are planned.

## GitHub App

A GitHub App instead of a bot account: tokens last an hour and only reach the repositories the app is
installed on. Each store instance registers its own app. The quickest way is GitHub's
[app manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
with this manifest (change the URLs):

```json
{
  "name": "my-xdc-store",
  "url": "https://apps.slothful.chat",
  "hook_attributes": { "url": "https://review.apps.slothful.chat/webhook" },
  "redirect_url": "https://review.apps.slothful.chat/",
  "public": false,
  "default_permissions": { "contents": "write", "pull_requests": "write", "actions": "read", "metadata": "read" },
  "default_events": ["pull_request", "workflow_run"]
}
```

Or by hand: Settings → Developer settings → GitHub Apps → New, with the same permissions and events.
Then install it on the catalog repository, generate a private key, and set `GITHUB_APP_ID`,
`GITHUB_APP_PRIVATE_KEY_FILE` and `GITHUB_WEBHOOK_SECRET`.

Permissions are used for: reading pull requests and CI artifacts (the review bundles); contents write for
opening upload pull requests, committing the pinned file and screenshots to the pull request's branch,
`review/pr-<n>` branches for forks, and merging; commenting.
