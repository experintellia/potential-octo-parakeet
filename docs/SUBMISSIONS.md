# Submissions and review

> Part of the plan in issue #24. Status: first version, not used for real submissions yet.

The catalog repository is the source of truth for the store. Every app is a file,
`catalog/<app id>.json`, and every new app or change is a pull request.

```
developer ──▶ submit page ──▶ pull request ──▶ CI: checks, AI report, screenshots ──▶ review bundle
                                                                                        │
store build ◀── pin + screenshots commit, merge ◀── reviewer approves in the review UI ◀┘
```

## 1. Submit page (`site/submit/`)

A static page in the store (Profile → Submit an app). Before the first app it asks for the **developer
profile** (name required; profile and donation links optional), kept in the browser until store accounts
exist and then part of the account. Release sources (GitHub, Codeberg) are the recommended ones. Guided fields with explanations, live validation
with the same rules CI uses (`site/submit/schema.js`), and the chat behaviours with the exact labels and icons the
store shows on app pages, grouped, with different options for apps and games. Two ways to send it:

- **Upload the .xdc** (when the store's service has uploads on): the page sends the file and the form to
  `POST /api/submit`; the service checks the basics and opens the pull request itself, through its GitHub
  App, adding `catalog/<id>.json` with `"upload": true` and the file as `catalog/<id>.xdc`. No GitHub
  account needed. Anonymous for now, so it is rate limited (5 per client per hour, 50 per day overall);
  once Delta Chat and Fediverse login exist it will need a signed-in person.
- **Open the pull request on GitHub**: GitHub's new-file page with the finished file, which forks the
  repository and proposes the pull request in a few clicks.

Self-hosted stores point the page at their repository with the `xdcstore-repo` and `xdcstore-branch`
meta tags in `site/submit/index.html`, and at their service with `xdcstore-service`.

## 2. Checks in CI (`.github/workflows/submission.yml`, `scripts/review/`)

Runs for every pull request that touches `catalog/`, with `pull_request_target`. It **never checks out or
runs the pull request's code**: it runs our own scripts from the base branch and reads the submission
files through the API as data. The submitted app only runs in headless Chromium, cut off from the network:
its page's only proxy is the app's own file server, which answers for nothing else (so no other hosts and
no other ports on the runner, also not over WebSocket or from workers), WebRTC may only use that proxy and
QUIC is off (`harness.mjs`). Chromium runs without its own sandbox on the runner, though, so a browser
exploit would run as the same user as the job. Two jobs:

- **check** (no secrets, every pull request): `run.mjs`, everything below except the AI steps. It checks
  the commit the event was about; if the pull request has moved on since, it stops instead.
- **ai** (needs `AI_API_KEY`): `ai-run.mjs`, the AI report and AI screenshots. It runs only for trusted
  pull requests: by an owner, member or collaborator, from a branch of the repository itself (but not the
  service's anonymous uploads, `submission/*`), or once a maintainer adds the **`ai-review`** label (look
  at the pull request first; the run covers the commit it was labelled at). Even then the key stays out of
  the process that runs the app: the app runs in `driver.mjs`, a separate process started with a clean
  environment, and the AI only sees screenshots and text from it. That keeps the key from the app itself,
  not from an exploit of Chromium (see above), which is why the ai job needs a trusted pull request. AI
  results are reused only from earlier AI bundles that a `submission.yml` run made (`prev-bundle.mjs`).
  The report is posted as a pull request comment (public, like the pull request), as plain text: no
  mentions, links, images or HTML.

`node scripts/review/run.mjs` does, per app:

- **validate** the file (`schema.js`);
- **fetch** the `.xdc` (the GitHub release named by `version`, else the newest; or the `xdc_url`; or the
  uploaded `catalog/<id>.xdc`), at most 50 MB, and record its sha256. A `sha256` in the file that doesn't
  match is an error;
- **unpack** it with a strict zip reader (`zip.mjs`: no `..` or absolute paths, size and file count limits);
- **check** it (`check.mjs`): `index.html`, `manifest.toml`, icon, size; which webxdc APIs the code calls;
  claimed behaviours vs. the code (claims "Live" but never joins a realtime channel, and so on);
  review-only flags: network attempts, `eval`, obfuscation, external URLs, `sendToChat`, `importFiles`,
  notifications;
- **AI suspiciousness report** (`ai-report.mjs`, ai job): the model reads the code and the findings and lists what a
  reviewer should look at, plus suggested category and behaviours. It only advises;
- **screenshots** (`shots.mjs`): the developer's own `screenshot_urls` and the first screen (check job),
  then in the ai job an AI agent that uses the app
  for a few steps (types sample text, adds items, starts a game) and picks screens that show it in use.
  Without an AI token: the first screen.

The output is a **review bundle** (`index.json`, then per app `report.json`, `ai-report.json`,
`screenshots.json`, `screenshots/`, `files/`, `app.xdc`), uploaded as the artifact
`review-pr-<number>-<head commit>`; the ai job adds the AI parts and uploads `review-pr-<…>-ai`, which the
review UI prefers. The check job fails when a check found an error, so the pull request shows it.
The review UI only trusts such an artifact when it was made by a `submission.yml` run for a pull request
(`pull_request_target`) or by hand on the default branch, and only when its `index.json` names the pull
request's current head commit: other workflows run with the pull request's own workflow files and could
upload an artifact with the same name.

### AI provider

Nothing is tied to one provider. Repository settings → Secrets and variables → Actions:

| name | kind | meaning |
|---|---|---|
| `AI_API_KEY` | secret | the token; without it the AI steps are skipped |
| `AI_PROVIDER` | variable | `anthropic` (default) or `openai` (any OpenAI-compatible API) |
| `AI_MODEL` | variable | model id; default `claude-opus-5-5` for anthropic, required for openai |
| `AI_BASE_URL` | variable | for OpenAI-compatible hosts (Hetzner, self-hosted, ...) |

`scripts/review/ai.mjs` is the one place that talks to providers; another API is one more function there.

### Locally

```sh
npm ci
node scripts/review/run.mjs --out review-out catalog/my-app.json            # downloads the .xdc
node scripts/review/run.mjs --out review-out --xdc my-app.xdc catalog/my-app.json   # uses a local file
```

## 3. Review UI (`server/`)

Part of the one small service (see [SERVER.md](SERVER.md)). A reviewer opens a pull request and gets:

- **Checks**: the findings, the webxdc APIs used, claimed vs. detected behaviours, the submission fields;
- **AI report**: risk, findings with file and line, suggestions compared with what was submitted;
- **Test**: the app running for 2 to 4 chat members side by side. Updates and realtime data go between
  them like in a chat, with an event log and an offline switch to test late delivery. Each member is a
  sandboxed frame without access to the review UI (opaque origin, its own capability URL, CSP);
- **Screenshots**: pick and order the screenshots the store shows;
- **Code**: every file of the `.xdc` in a read-only Monaco editor.

**Approve and merge** first commits, on top of the reviewed commit, the catalog file **pinned** to the
reviewed `.xdc` (its `sha256`, and the release tag as `version`) and the approved screenshots
(`site/screenshots/<app id>/`), then merges, and comments on the pull request. Everything is pinned to the
reviewed commit, so a later push can't slip through. For pull requests from the repository itself the
commit goes on their branch; forks can't be pushed to, so their reviewed commit is copied to a
`review/pr-<n>` branch, gets the commit there and is merged from it (GitHub then shows the pull request as
merged) and the branch is deleted. A pull request that also changes files outside `catalog/` (checked
against the forge's list of changed files, not the bundle) can't be approved here; it needs a normal code
review. **Request changes** posts the reviewer's note as a comment. The store's next build picks up the app.

### Updates

Updates go through the same pipeline, but as a quick review: a supply-chain attack usually comes as an
update of an app that was clean before, so updates are reviewed too, just faster. For a pull request that
changes an existing `catalog/<id>.json`, CI also fetches the **approved version** (the pinned file on the
base branch, checked against its `sha256`) and writes `previous/` and `changes.json` into the bundle. The
review UI then opens on a **Changes** tab: which files changed, were added or removed (with sizes), and a
side-by-side diff of each one. Minified code is marked; its diff says little, but "only the CSS changed"
still says a lot. The store's screenshots stay unless the reviewer picks new ones.

Apps from **GitHub or Codeberg releases** update by themselves: the **release watcher**
(`.github/workflows/release-watch.yml`, `scripts/review/watch-releases.mjs`, daily) looks for a newer
release of every pinned app and opens an update pull request that moves `version` to the new tag, then
starts the checks on it. One update per app at a time; newer releases wait until it is merged or closed.
(It needs Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests".)
Apps from a direct link or an upload are updated by hand: a pull request with the new link or file. The
old `sha256` may stay in the file; approving re-pins it.

### Store page

Every review has a **Store page** tab: the listing (name, subtitle, description, category, tags, chat
behaviours) as editable fields next to a preview of the app page, with the AI's draft (subtitle,
description, category, behaviours) one click away. Edits go with **Approve and merge** and land in the
merged catalog file; the service accepts only these fields and checks them with the submission rules.
The approval comment says which fields the reviewer changed.

### Apps from the official collection (xdcget import)

The apps of the official webxdc collection ([webxdc.org/apps](https://webxdc.org/apps/), built with xdcget)
are not taken over as they are: each one comes in as its own pull request and is reviewed like a submission.
`.github/workflows/xdcget-import.yml` runs `scripts/review/import-xdcget.mjs`, which reads
`xdcget-lock.json` and, newest first, opens a pull request per app that the store doesn't have yet, branch
`import/xdcget/<app id>`, label `xdcget-import`. The file is prefilled from what xdcget knows (name, its
one-line description, the release on GitHub or Codeberg, the developer from the repo owner, screenshots from
the README) and from our earlier hand-picked entry in `catalog.json`, and marked `"imported": "xdcget"`.
The pull request lists what still needs a human.

- Only a few are open at a time (input `max_open`, or the variable `XDCGET_MAX_OPEN`, default 2). When one is
  merged or closed, the next one opens; a daily run picks up new apps in the collection.
- In the review UI an imported app opens on the **Store page** tab with a checklist: subtitle, description,
  category, behaviours, screenshots, tried in the Test tab. A field counts once edited or marked *Looks good*.
  Approving with open items asks first.
- **Close without merging** to leave an app out; the import then skips it. Run the workflow with
  `apps: <id>` to import it again.
- Once merged, the reviewed `catalog/<id>.json` replaces the app's `xdcget` entry in `catalog.json`
  (which keeps only `featured` and `edition`), but only if it has `"imported": "xdcget"` and the same source
  repo (or direct link) as the collection's entry; otherwise the build keeps the hand-picked listing and
  skips the file.
- The checks trust `"imported": "xdcget"` only on an `import/xdcget/<id>` branch of this repository (or in an
  update of a file that was imported before) and report it as an error anywhere else. A submission whose id
  is a hand-picked official app is an error too, unless it is that app's import.

### Not every commit costs an AI run

The AI steps are the expensive part, so they aren't repeated needlessly: the ai job fetches the pull
request's last AI bundle and keeps the AI report and AI screenshots of every app whose `.xdc`, listing text
and AI model are unchanged (`ai-key.txt` in the bundle). A commit that only changes the license, donation link or
screenshot links, or the commit the review UI adds when approving, doesn't rerun the agent. A manual run with
`fresh` redoes them.

Updates of an app: the store build only ships the pinned file
(`scripts/build_apps.py` skips an app whose `.xdc` no longer matches `sha256`), so a new release reaches the
store only through a pull request that changes `version`/`sha256`.
