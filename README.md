# xdc store (working title)

> **Status: rough idea and prototype.** Nothing here is stable, decided or production ready.
> Expect things to be renamed, rewritten or thrown away.

An experiment toward an alternative app picker / app store for
[webxdc](https://webxdc.org) mini apps, next to the existing
[webxdc.org/apps](https://webxdc.org/apps/) picker built with xdcget.

The long-term idea is a store that helps people find *good* apps: highlighted
quality apps, user ratings and moderated comments, and tags that say how well an
app uses webxdc (is the editor collaborative? does the game have a shared
scoreboard or multiplayer?). Eventually it should be self-hostable, with a
submission pipeline and an admin/moderation interface.

See [docs/PLAN.md](docs/PLAN.md) for the rough plan.

> **The apps listed right now are a handpicked, semi-random subset for testing the store**
> (experintellia's own apps plus a selection from the official collection). They are not a
> ranking or a recommendation; apps that are missing aren't worse, just not added yet.

## What exists right now

The first goal is narrow: **can an installable PWA store get an app into Delta Chat
with one tap on Android and iOS?** (Desktop already opens `.xdc` files, and
dragging them in from a file browser mostly works, except in the Flatpak build.)

- `catalog.json`: the starting app set, experintellia's own apps (MD-Docs, Halvsies,
  Grocery Board, Data Dealer). The build pulls each one's newest GitHub release `.xdc`
  and serves it from the store itself.
- `site/`: a tiny installable PWA (plain HTML/JS, no build step) that lists the apps,
  with a “Get” link, a “Share…” button (Web Share API with files) and a
  platform test report you can copy.
- `scripts/build_apps.py`: fetches the catalog releases, writes
  `site/apps.json` and `site/xdcget-lock.json` (the list Delta Chat Desktop's app picker reads), and tags each app by detected webxdc API usage (a first sketch of
  the tagging idea: it shows an API is called, not that the feature is good).
- `.github/workflows/pages.yml`: builds and deploys `site/` to GitHub Pages on push to `main`
  and once a day, so new app releases show up.

- `catalog/` + `site/submit/`: app submissions. Developers fill in the guided
  [submit page](site/submit/), which opens a pull request with `catalog/<id>.json`.
- `scripts/review/` + `.github/workflows/submission.yml`: checks every submission pull request
  (unpack, validate, webxdc API use, AI suspiciousness report, AI screenshots) and uploads a review bundle.
  See [docs/SUBMISSIONS.md](docs/SUBMISSIONS.md).
- `server/`: the one small service (Rust + SQLite). Today the review UI: test the app with several chat
  members side by side, read the code, pick screenshots, approve and merge. Login, ratings and reviews
  come next. See [docs/SERVER.md](docs/SERVER.md) and the plan in issue #24.

What works where, what we found in the Delta Chat sources and what still needs testing on
real phones: [docs/delta-chat-xdc-handling.md](docs/delta-chat-xdc-handling.md).

**Short version:** point Delta Chat's own app picker at this store
(*Settings → Advanced → App Picker URL*). The same URL works on Android, iOS (they show the
page) and Desktop (it reads `xdcget-lock.json` from it).
Opening the store as a standalone PWA in a phone browser and handing a `.xdc` to
Delta Chat is much shakier.

## Run locally

```sh
GITHUB_TOKEN=... python3 scripts/build_apps.py   # token optional, avoids API rate limits
python3 -m http.server -d site 8000
```

Open http://localhost:8000. Service workers need `localhost` or HTTPS.

## GitHub Pages

In the repo settings, set *Pages → Build and deployment → Source* to **GitHub Actions**.
After that every push to `main` deploys to
`https://experintellia.github.io/potential-octo-parakeet/`.

## Tests

End-to-end tests (Playwright) check the main flows of the store page: Discover, app details,
Back navigation and scroll positions, Escape, tabs, categories, search, favourites, editions,
developer pages and how the Get link behaves in the browser, the installed iOS app and Delta
Chat's picker. They run against `site/` with a fixed catalog (`tests/fixtures/apps.json`), so
no build or network is needed.

```sh
npm ci
npx playwright install chromium
npm test
```

Unit tests for the submission checks: `npm run test:unit`. The service: `cd server && cargo test`; the
review UI end to end: `XDCSTORE_BIN=server/target/debug/xdcstore npx playwright test tests/review-ui.spec.mjs`.

CI runs them on every pull request and on pushes to `main`.
