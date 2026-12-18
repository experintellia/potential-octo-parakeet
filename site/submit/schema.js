// The format of a store submission: one file per app, catalog/<id>.json in the repo.
// Shared by the submit page (in the browser) and the submission checks in CI (Node),
// so both agree on what a valid submission is. No dependencies.

export const CATEGORIES = {
  game: "Games", organisation: "Lists & Tasks", calendar: "Calendar & Time", office: "Docs & Notes",
  poll: "Polls & Decisions", tool: "Utilities", media: "Music & Creative", retro: "Emulators & Retro",
  dev: "Developer Tools",
};

// Topic tags that are not categories; any category id also works as a tag (an app shows in up to 3 categories).
export const TOPICS = ["finance", "education", "wellbeing", "reading", "social", "family", "travel", "game:puzzle",
  "game:arcade", "game:board", "game:card", "game:word", "game:strategy"];

// How the app behaves in the chat: the same behaviour tags, labels and explanations the store shows on
// app pages (site/app.js BEHAVIOUR), so developers pick exactly what visitors will see. The developer
// claims them, CI checks the claims against the webxdc APIs the code calls, a reviewer confirms them in
// the two-person emulator.
export const BEHAVIOURS = {
  collaborative: ["Shared with everyone", "Everyone in the chat sees and edits the same thing. Works offline too, changes arrive later."],
  realtime: ["Live", "While it's open, you see the others' changes the moment they happen."],
  multiplayer: ["Play together", "Several people from the chat play in the same game."],
  "game:turn-based": ["Take turns", "Make your move whenever you like. The others go on when they open it."],
  "game:realtime": ["Play live", "Everyone plays at the same time."],
  highscore: ["Shared high scores", "One leaderboard for everyone in the chat."],
  solo: ["Just for you", "Everyone in the chat gets their own copy. Nothing is shared."],
  "this-device-only": ["Stays on this device", "Your data isn't synced to your other devices."],
  "live-only": ["Needs others online", "Only works while the others have it open at the same time."],
};
// which webxdc API a behaviour needs, for the check and as a hint on the submit page
/** Icon (24px SVG path) and colour per behaviour; the same as BEHAVIOUR in site/app.js. */
const I = {
  people: "M16 11c1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3 1.34 3 3 3Zm-8 0c1.66 0 3-1.34 3-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3Zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5Zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5Z",
  bolt: "M7 2v11h3v9l7-12h-4l4-8H7Z",
  trophy: "M19 5h-2V3H7v2H5c-1.1 0-2 .9-2 2v1c0 2.55 1.92 4.63 4.39 4.94A5 5 0 0 0 11 15.9V19H7v2h10v-2h-4v-3.1a5 5 0 0 0 3.61-2.96C19.08 12.63 21 10.55 21 8V7c0-1.1-.9-2-2-2ZM5 8V7h2v3.82C5.84 10.4 5 9.3 5 8Zm14 0c0 1.3-.84 2.4-2 2.82V7h2v1Z",
  hourglass: "M6 2v6l4 4-4 4v6h12v-6l-4-4 4-4V2H6Zm10 14.5V20H8v-3.5l4-4 4 4Z",
  person: "M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4Zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4Z",
  phone: "M17 1H7c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-2-2-2Zm0 18H7V5h10v14Z",
  wifi: "M1 9l2 2a12.73 12.73 0 0 1 18 0l2-2C16.93 2.93 7.08 2.93 1 9Zm8 8 3 3 3-3a4.24 4.24 0 0 0-6 0Zm-4-4 2 2a7.07 7.07 0 0 1 10 0l2-2a9.9 9.9 0 0 0-14 0Z",
  game: "M7.5 6h9A5.5 5.5 0 0 1 22 11.5v1.2a4.3 4.3 0 0 1-7.6 2.8L13.5 14.5h-3l-.9 1a4.3 4.3 0 0 1-7.6-2.8v-1.2A5.5 5.5 0 0 1 7.5 6ZM7 9v2H5v2h2v2h2v-2h2v-2H9V9H7Zm9.5 0a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Zm-2 3a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z",
};
export const BEHAVIOUR_ICONS = {
  collaborative: [I.people, "#0ea5e9"], realtime: [I.bolt, "#f59e0b"], multiplayer: [I.game, "#db2777"],
  "game:turn-based": [I.hourglass, "#8b5cf6"], "game:realtime": [I.bolt, "#f59e0b"], highscore: [I.trophy, "#eab308"],
  solo: [I.person, "#64748b"], "this-device-only": [I.phone, "#64748b"], "live-only": [I.wifi, "#ef4444"],
};
/** The behaviours the submit page offers, grouped, for apps and for games. */
export const BEHAVIOUR_GROUPS = {
  app: [["Who sees what", ["collaborative", "solo"]], ["Live and offline", ["realtime", "live-only", "this-device-only"]]],
  game: [["Playing together", ["multiplayer", "game:turn-based", "game:realtime", "solo"]], ["Extras", ["highscore", "live-only", "this-device-only"]]],
};

export const NEEDS_UPDATES = ["collaborative", "highscore", "game:turn-based"];
export const NEEDS_REALTIME = ["realtime", "game:realtime", "live-only"];
export const SHARES_NOTHING = ["solo", "this-device-only"];

export const LIMITS = { subtitle: 60, description: 1500, tags: 5, screenshots: 5, name: 40 };
export const ID_RE = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** Forges whose releases the store reads (`forge` next to `repo`); any other Forgejo/Gitea host works too. */
export const FORGES = { "github.com": "GitHub", "codeberg.org": "Codeberg" };

const https = (u) => { try { return new URL(u).protocol === "https:"; } catch { return false; } };

/** Check a submission. Returns a list of problems (empty = valid). `id` is the file name without .json. */
export function validate(sub, id) {
  const errs = [];
  if (!sub || typeof sub !== "object" || Array.isArray(sub)) return ["The file must contain one JSON object."];
  const known = new Set(FIELD_ORDER);
  for (const k of Object.keys(sub)) if (!known.has(k)) errs.push(`Unknown field "${k}".`);
  if (id !== undefined && !ID_RE.test(id)) errs.push(`The file name must be the app id: 3 to 50 lowercase letters, digits or dashes (got "${id}").`);

  const hasRepo = typeof sub.repo === "string", hasUrl = typeof sub.xdc_url === "string", hasUpload = sub.upload === true;
  if (hasRepo + hasUrl + hasUpload !== 1)
    errs.push('Give exactly one of "repo" (a GitHub or Codeberg repo with .xdc releases), "xdc_url" (a direct https link to the .xdc) or "upload": true (the .xdc is catalog/<id>.xdc next to this file).');
  if (sub.upload !== undefined && sub.upload !== true) errs.push('"upload" can only be true.');
  if (sub.author !== undefined && (typeof sub.author !== "string" || !sub.author.trim() || sub.author.length > 60)) errs.push('"author" is the developer\'s name, up to 60 characters.');
  // Set by the reviewer when the app is approved: the store then serves exactly the reviewed file.
  // A new version is a new pull request that changes them, so updates are reviewed again.
  if (sub.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sub.sha256)) errs.push('"sha256" must be 64 lowercase hex digits.');
  if (sub.version !== undefined && (typeof sub.version !== "string" || !sub.version || sub.version.length > 60)) errs.push('"version" is the release tag, up to 60 characters.');
  if (hasRepo && !REPO_RE.test(sub.repo)) errs.push('"repo" must look like "owner/name".');
  if (sub.forge !== undefined && (!hasRepo || typeof sub.forge !== "string" || !HOST_RE.test(sub.forge)))
    errs.push('"forge" is the host of "repo" (default github.com, e.g. codeberg.org) and only goes with "repo".');
  if (sub.asset !== undefined && (!hasRepo || typeof sub.asset !== "string" || !sub.asset.endsWith(".xdc")))
    errs.push('"asset" is the release file name (ending in .xdc) and only goes with "repo".');
  if (hasUrl && !https(sub.xdc_url)) errs.push('"xdc_url" must be an https link.');
  if (hasUrl && !https(sub.source_code_url)) errs.push('With "xdc_url", "source_code_url" (https link to the source code) is required.');
  if (sub.source_code_url !== undefined && !https(sub.source_code_url)) errs.push('"source_code_url" must be an https link.');

  const str = (k, max, required) => {
    const v = sub[k];
    if (v === undefined) { if (required) errs.push(`"${k}" is required.`); return; }
    if (typeof v !== "string" || !v.trim()) errs.push(`"${k}" must be a non-empty text.`);
    else if (v.length > max) errs.push(`"${k}" is ${v.length} characters, at most ${max}.`);
  };
  str("name", LIMITS.name, false);
  str("subtitle", LIMITS.subtitle, true);
  str("description", LIMITS.description, true);
  str("license", 40, false);
  str("contact_note", 300, false);

  if (!CATEGORIES[sub.category]) errs.push(`"category" must be one of: ${Object.keys(CATEGORIES).join(", ")}.`);
  const list = (k, ok, max) => {
    const v = sub[k];
    if (v === undefined) return;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return errs.push(`"${k}" must be a list of texts.`);
    if (v.length > max) errs.push(`"${k}" has ${v.length} entries, at most ${max}.`);
    for (const x of v) if (!ok(x)) errs.push(`"${k}": "${x}" is not allowed.`);
    if (new Set(v).size !== v.length) errs.push(`"${k}" lists something twice.`);
  };
  list("tags", (t) => TOPICS.includes(t) || (CATEGORIES[t] && t !== sub.category), LIMITS.tags);
  list("behaviour", (b) => b in BEHAVIOURS, 6);
  list("screenshot_urls", https, LIMITS.screenshots);
  // set by the xdcget import (scripts/review/import-xdcget.mjs): the developer didn't write this store page
  if (sub.imported !== undefined && sub.imported !== "xdcget") errs.push('"imported" can only be "xdcget".');
  if (sub.donate !== undefined && !https(sub.donate)) errs.push('"donate" must be an https link.');
  if (sub.author_url !== undefined && !https(sub.author_url)) errs.push('"author_url" (the developer\'s profile link) must be an https link.');
  const b = new Set(sub.behaviour || []);
  if (b.has("solo") && [...b].some((x) => !SHARES_NOTHING.includes(x)))
    errs.push('"solo" means nothing is shared, so it can\'t go with shared or live behaviours.');
  return errs;
}

/** Field order for the file the submit page writes, so diffs stay readable. */
export const FIELD_ORDER = ["repo", "forge", "asset", "xdc_url", "upload", "source_code_url", "version", "sha256", "name", "author", "author_url",
  "subtitle", "description", "category", "tags", "behaviour", "license", "screenshot_urls", "donate", "contact_note", "imported"];

export function toFile(sub) {
  const out = {};
  for (const k of FIELD_ORDER) {
    const v = sub[k];
    if (v === undefined || v === "" || (Array.isArray(v) && !v.length)) continue;
    out[k] = v;
  }
  return JSON.stringify(out, null, 2) + "\n";
}
