// xdc store: plain JS, no build step. App-store style home, detail view and setup sheets.
// Keep this page free of in-page navigation (only .xdc links and external links):
// inside Delta Chat's Android app picker every non-.xdc navigation is opened in the
// external browser, and on iOS only same-host navigation is allowed.

const $ = (sel) => document.querySelector(sel);
const log = [];

function note(line) {
  log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  renderReport();
}

// ---------- environment detection (heuristics, see docs/delta-chat-xdc-handling.md) ----------
const ua = navigator.userAgent;
const env = {
  isAndroid: /Android/i.test(ua),
  isIOS: /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1),
  standalone: matchMedia("(display-mode: standalone)").matches || navigator.standalone === true,
};
// Android WebViews put "; wv)" in the UA. iOS WKWebViews (like Delta Chat's picker) lack "Safari/".
env.androidWebView = env.isAndroid && /; wv\)/.test(ua);
env.iosWebView = env.isIOS && !/Safari\//.test(ua) && !env.standalone;
env.probablyDeltaChatPicker = env.androidWebView || env.iosWebView;

const MIME_VARIANTS = ["application/webxdc+zip", "application/octet-stream", "application/zip"];
let shareSupport = {}; // mime -> canShare result

function detectShareSupport() {
  const out = { "navigator.share": typeof navigator.share === "function", "navigator.canShare": typeof navigator.canShare === "function" };
  if (out["navigator.canShare"]) {
    for (const type of MIME_VARIANTS) {
      try {
        shareSupport[type] = navigator.canShare({ files: [new File(["x"], "test.xdc", { type })] });
      } catch (e) {
        shareSupport[type] = `error: ${e.name}`;
      }
    }
    try {
      shareSupport["test.zip (application/zip)"] = navigator.canShare({ files: [new File(["x"], "test.zip", { type: "application/zip" })] });
    } catch (e) {
      shareSupport["test.zip (application/zip)"] = `error: ${e.name}`;
    }
  }
  return out;
}
const shareApi = detectShareSupport();
const bestShareMime = MIME_VARIANTS.find((t) => shareSupport[t] === true);

// ---------- report ----------
function renderReport() {
  const lines = [
    `store: ${location.href}`,
    `ua: ${ua}`,
    `android=${env.isAndroid} ios=${env.isIOS} standalone=${env.standalone}`,
    `looks like Delta Chat app picker (guess): ${env.probablyDeltaChatPicker}`,
    `share api: ${JSON.stringify(shareApi)}`,
    `canShare(.xdc file) by type: ${JSON.stringify(shareSupport)}`,
    `service worker: ${"serviceWorker" in navigator}`,
    "",
    "log:",
    ...log,
  ];
  $("#report").textContent = lines.join("\n");
}

// ---------- apps ----------
// navigator.share() needs a fresh user gesture. Safari in particular rejects it if we
// await a network fetch first, so the .xdc files are fetched ahead of time.
const preloaded = new Map(); // app.id -> File
const PRELOAD_LIMIT = 2 * 1024 * 1024;
async function preload(app) {
  const type = bestShareMime || "application/webxdc+zip";
  try {
    const res = await fetch(app.xdc);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    preloaded.set(app.id, new File([await res.blob()], `${app.id}.xdc`, { type }));
  } catch (e) {
    note(`preload ${app.id}: ${e}`);
  }
}

async function shareApp(app) {
  if (!preloaded.has(app.id)) {
    note(`share ${app.id}: not preloaded, fetching now (${(app.size / 1048576).toFixed(1)} MiB)`);
    await preload(app);
  }
  const file = preloaded.get(app.id);
  if (!file) return;
  try {
    note(`share ${app.id}: canShare=${navigator.canShare ? navigator.canShare({ files: [file] }) : "n/a"} type=${file.type}`);
    await navigator.share({ files: [file] });
    note(`share ${app.id}: share sheet resolved (a target accepted it; did Delta Chat open?)`);
  } catch (e) {
    note(`share ${app.id}: ${e.name}: ${e.message}`);
  }
}

// ---------- helpers ----------
const CATEGORY_LABEL = { game: "Games", organisation: "Lists & Tasks", calendar: "Calendar & Time", office: "Docs & Notes",
  finance: "Finance", poll: "Polls & Decisions", tool: "Utilities", media: "Music & Creative", retro: "Emulators & Retro", dev: "Developer Tools",
  other: "Other" };
// category icons (24x24, filled, same style as the tab bar); every category gets its own colour and glyph
const CATEGORY_ICON = {
  office: ["#2563eb", "M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 1.5V9h5.5L13 3.5ZM8 12v2h8v-2H8Zm0 4v2h8v-2H8Z"],
  organisation: ["#0d9488", "M4 4h3v3H4V4Zm5 .5h11v2H9v-2ZM4 10.5h3v3H4v-3Zm5 .5h11v2H9v-2ZM4 17h3v3H4v-3Zm5 .5h11v2H9v-2Z"],
  calendar: ["#dc2626", "M7 2v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H9V2H7Zm-2 7h14v11H5V9Zm7 1.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm-.75 1.5h1.5v2.2l1.6 1-.75 1.3-2.35-1.4V12Z"],
  game: ["#db2777", "M7.5 6h9A5.5 5.5 0 0 1 22 11.5v1.2a4.3 4.3 0 0 1-7.6 2.8L13.5 14.5h-3l-.9 1a4.3 4.3 0 0 1-7.6-2.8v-1.2A5.5 5.5 0 0 1 7.5 6ZM7 9v2H5v2h2v2h2v-2h2v-2H9V9H7Zm9.5 0a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Zm-2 3a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z"],
  finance: ["#16a34a", "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 4v1.1c1.6.3 2.8 1.3 3 2.9h-2c-.1-.7-.8-1.2-2-1.2-1.3 0-2 .5-2 1.2 0 .6.4 1 2.3 1.4 2.4.5 3.9 1.3 3.9 3.3 0 1.6-1.2 2.7-3.2 3V19h-2v-1.3c-1.8-.3-3.1-1.4-3.2-3.1h2c.1.8.9 1.4 2.3 1.4 1.5 0 2.1-.6 2.1-1.3 0-.7-.5-1.1-2.3-1.5-2.2-.5-3.8-1.2-3.8-3.2 0-1.5 1.2-2.6 2.9-2.9V6h2Z"],
  poll: ["#ca8a04", "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm2 10v4h2v-4H7Zm4-6v10h2V7h-2Zm4 3v7h2v-7h-2Z"],
  tool: ["#ea580c", "M21.7 6.3a6 6 0 0 1-8 7.2l-6.8 6.8a2.4 2.4 0 0 1-3.4-3.4l6.8-6.8a6 6 0 0 1 7.2-8l-3.6 3.6.6 3 3 .6 3.6-3.6.6.6Z"],
  media: ["#9333ea", "M20 3v12.5a3.5 3.5 0 1 1-2-3.16V7.3l-8 1.6v8.6a3.5 3.5 0 1 1-2-3.16V5l12-2Z"],
  retro: ["#65a30d", "M7 3h10a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Zm0 2.5v6h10v-6H7ZM8.5 14v1.5H7v2h1.5V19h2v-1.5H12v-2h-1.5V14h-2Zm7.5.5a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z"],
  dev: ["#475569", "M14.6 3.3 16.5 4 9.4 20.7 7.5 20l7.1-16.7ZM6.4 7.4l1.4 1.4L4.6 12l3.2 3.2-1.4 1.4L1.8 12l4.6-4.6Zm11.2 0L22.2 12l-4.6 4.6-1.4-1.4 3.2-3.2-3.2-3.2 1.4-1.4Z"],
  other: ["#7c3aed", "M12 2l2.4 5.6L20 10l-5.6 2.4L12 18l-2.4-5.6L4 10l5.6-2.4L12 2Zm7 12 1.2 2.8L23 18l-2.8 1.2L19 22l-1.2-2.8L15 18l2.8-1.2L19 14Z"],
};
// An app belongs to its primary category plus every tag that is also a category id (max 3).
// The primary one is shown on the app; category pages and counts use all of them.
function categoriesOf(app) {
  return [...new Set([app.category, ...(app.tags || []).filter((t) => CATEGORY_LABEL[t] && t !== "other")])].slice(0, 3);
}
function inCategory(app, cat) { return categoriesOf(app).includes(cat); }
function catIcon(cat, size = 36) {
  const [color, d] = CATEGORY_ICON[cat] || CATEGORY_ICON.other;
  const span = el("span", { class: "cat-badge", "aria-hidden": "true" });
  span.style.cssText = `--c:${color};width:${size}px;height:${size}px`;
  span.innerHTML = `<svg viewBox="0 0 24 24"><path d="${d}"/></svg>`;
  return span;
}

// How an app behaves in a chat. Only user-facing behaviour is public; permission-like signals
// (sends to chat, imports files, notifications) stay in review.
const P = {
  people: "M16 11c1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3 1.34 3 3 3Zm-8 0c1.66 0 3-1.34 3-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3Zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5Zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5Z",
  bolt: "M7 2v11h3v9l7-12h-4l4-8H7Z",
  trophy: "M19 5h-2V3H7v2H5c-1.1 0-2 .9-2 2v1c0 2.55 1.92 4.63 4.39 4.94A5 5 0 0 0 11 15.9V19H7v2h10v-2h-4v-3.1a5 5 0 0 0 3.61-2.96C19.08 12.63 21 10.55 21 8V7c0-1.1-.9-2-2-2ZM5 8V7h2v3.82C5.84 10.4 5 9.3 5 8Zm14 0c0 1.3-.84 2.4-2 2.82V7h2v1Z",
  hourglass: "M6 2v6l4 4-4 4v6h12v-6l-4-4 4-4V2H6Zm10 14.5V20H8v-3.5l4-4 4 4Z",
  person: "M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4Zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4Z",
  phone: "M17 1H7c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-2-2-2Zm0 18H7V5h10v14Z",
  wifi: "M1 9l2 2a12.73 12.73 0 0 1 18 0l2-2C16.93 2.93 7.08 2.93 1 9Zm8 8 3 3 3-3a4.24 4.24 0 0 0-6 0Zm-4-4 2 2a7.07 7.07 0 0 1 10 0l2-2a9.9 9.9 0 0 0-14 0Z",
};
const BEHAVIOUR = {
  collaborative: [P.people, "#0ea5e9", "Shared with everyone", "Everyone in the chat sees and edits the same thing. Works offline too, changes arrive later."],
  realtime: [P.bolt, "#f59e0b", "Live", "While it's open, you see the others' changes the moment they happen."],
  multiplayer: [null, "#db2777", "Play together", "Several people from the chat play in the same game."],
  "game:turn-based": [P.hourglass, "#8b5cf6", "Take turns", "Make your move whenever you like. The others go on when they open it."],
  "game:realtime": [P.bolt, "#f59e0b", "Play live", "Everyone plays at the same time."],
  highscore: [P.trophy, "#eab308", "Shared high scores", "One leaderboard for everyone in the chat."],
  solo: [P.person, "#64748b", "Just for you", "Everyone in the chat gets their own copy. Nothing is shared."],
  "this-device-only": [P.phone, "#64748b", "Stays on this device", "Your data isn't synced to your other devices."],
  "live-only": [P.wifi, "#ef4444", "Needs others online", "Only works while the others have it open at the same time."],
};
const BEHAVIOUR_ORDER = Object.keys(BEHAVIOUR);
function behaviourOf(app) {
  const set = new Set(app.behaviour || []);
  if (!set.size && app.detected_tags.includes("shared-state")) set.add("collaborative");
  if (app.detected_tags.includes("realtime")) set.add("realtime");
  return BEHAVIOUR_ORDER.filter((b) => set.has(b));
}
function tagLabel(t) {
  if (CATEGORY_LABEL[t]) return CATEGORY_LABEL[t];
  return capitalize(t.replace(/^game:/, "").replace(/-/g, " "));
}
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) e.setAttribute(k, v);
  }
  e.append(...kids.filter((k) => k !== null && k !== undefined));
  return e;
};
function formatSize(bytes) {
  const kb = bytes / 1024;
  return kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(kb))} KB`;
}
const capitalize = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);
const subtitleOf = (app) => app.subtitle || capitalize(app.description.split(". ")[0]);
const iconOf = (app) => app.icon || "icons/icon-192.png";
function icon(app, size) {
  return el("img", { class: "icon", src: iconOf(app), alt: "", width: size, height: size, loading: "lazy" });
}

// Plain link, no `download` attribute: Delta Chat's app picker intercepts navigations to *.xdc.
// The installed iOS app (home screen PWA) has no download manager: a plain link replaces the app
// with a file page without a back button, and a new tab only shows an empty in-app browser.
// So there, Get loads the file and opens the iOS share sheet with it ("Save to Files", Delta Chat,
// AirDrop, ...). Everywhere else, above all inside Delta Chat's app picker, Get stays a plain
// same-page link, which the picker needs to attach the file.
const IOS_PWA = env.isIOS && env.standalone;
async function getInIosApp(app, btn) {
  const label = btn.textContent;
  if (!preloaded.has(app.id)) {
    btn.textContent = "…";
    await preload(app);
  }
  const file = preloaded.get(app.id);
  if (!file) { btn.textContent = "Retry"; return; }
  try {
    await navigator.share({ files: [file] });
    btn.textContent = label;
  } catch (e) {
    // iOS only opens the share sheet straight from a tap; after loading a bigger file it may refuse,
    // so the next tap shares the file that is now ready
    btn.textContent = e.name === "AbortError" ? label : "Save";
    note(`get ${app.id} (iOS app): ${e.name}: ${e.message}`);
  }
}
function getButton(app, extraClass = "") {
  return el("a", {
    class: `get ${extraClass}`.trim(), href: app.xdc, "aria-label": `Get ${app.name}`,
    onclick: (e) => {
      e.stopPropagation();
      note(`get ${app.id}: tapped link ${app.xdc}`);
      if (IOS_PWA && navigator.share) { e.preventDefault(); getInIosApp(app, e.currentTarget); }
    },
  }, "Get");
}

// ---------- home ----------
let allApps = [];
let developers = {}; // name -> { donate }

function heroCard(app) {
  const card = el("div", { class: "hero-card", role: "button", tabindex: "0", "aria-label": app.name,
    onclick: () => openDetail(app.id),
    onkeydown: (e) => { if (e.key === "Enter") openDetail(app.id); } });
  const bg = el("div", { class: "hero-bg" });
  bg.style.backgroundImage = `url("${iconOf(app)}")`;
  card.append(
    bg,
    el("span", { class: "hero-label" }, "Editor's pick"),
    el("div", { class: "hero-title" }, subtitleOf(app)),
    app.screenshots[0] ? el("img", { class: "hero-shot", src: app.screenshots[0], alt: "" }) : null,
    el("div", { class: "hero-foot" }, icon(app, 52), el("div", { class: "meta" }, el("b", {}, app.name), catLink(app.category, CATEGORY_LABEL[app.category] || capitalize(app.category))), getButton(app)),
  );
  card.querySelector(".hero-foot .icon").style.cssText = "width:52px;height:52px";
  return card;
}

// ---------- editions: variants of one app by the same author, shown as one entry ----------
// apps.json lists every edition as its own app with `edition: {group, label, note, main}`.
function groupEditions(apps) {
  const out = [];
  for (const a of apps) {
    if (!a.edition) { out.push(a); continue; }
    const gid = a.edition.group;
    if (out.some((x) => x.id === gid)) continue;
    const eds = apps.filter((x) => x.edition && x.edition.group === gid)
      .map((x) => ({ id: x.id, label: x.edition.label, note: x.edition.note, main: !!x.edition.main, app: x }));
    const main = eds.find((e) => e.main) || eds[0];
    out.push({ ...main.app, id: gid, editions: eds, edition: main.id });
  }
  return out;
}
// The group's own fields (id, name, subtitle, description) stay; download, size, version and screenshots follow the edition.
function withEdition(app, edId) {
  if (!app.editions) return app;
  const e = app.editions.find((x) => x.id === edId) || app.editions[0];
  return { ...e.app, id: app.id, name: app.name, subtitle: app.subtitle, description: app.description,
    editions: app.editions, edition: e.id };
}
function findApp(id) {
  const direct = allApps.find((a) => a.id === id);
  if (direct) return direct.editions ? withEdition(direct, direct.edition) : direct;
  const group = allApps.find((a) => a.editions && a.editions.some((e) => e.id === id));
  return group ? withEdition(group, id) : null;
}

function tile(app, rank) {
  return el("li", { class: "tile", role: "button", tabindex: "0", onclick: () => openDetail(app.id),
    onkeydown: (e) => { if (e.key === "Enter") openDetail(app.id); } },
    icon(app, 64),
    rank ? el("span", { class: "rank" }, String(rank)) : null,
    el("div", { class: "tile-text" }, el("b", {}, app.name), el("span", {}, subtitleOf(app)), tileRating(app)),
    el("div", { class: "get-wrap" }, getButton(app),
      el("span", { class: "get-note" }, app.editions ? `${app.editions.length} editions` : formatSize(app.size))),
  );
}

// Editor's picks in a different order each day (same order all day, so the page doesn't jump on reload)
function dailyShuffle(list) {
  let seed = Math.floor(Date.now() / 86400000);
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}
function renderHome() {
  const picks = dailyShuffle(allApps.filter((a) => a.featured));
  const heroApps = picks.length ? picks : allApps.slice(0, 3);
  $("#hero").replaceChildren(...heroApps.map(heroCard));
  $("#hero-dots").replaceChildren(...heroApps.map((_, i) => el("span", { class: i === 0 ? "on" : "" })));
  $("#hero").onscroll = () => {
    const track = $("#hero");
    const i = Math.round(track.scrollLeft / (track.firstElementChild?.offsetWidth + 14 || 1));
    [...$("#hero-dots").children].forEach((d, j) => d.classList.toggle("on", j === i));
  };

  const newest = [...allApps].sort((a, b) => (b.released_at || "").localeCompare(a.released_at || ""));
  const newTrack = el("ul", { class: "row-track" }, ...newest.slice(0, 10).map((a) => tile(a)));
  newTrack.style.setProperty("--rows", Math.min(3, newest.length));
  $("#new-row").replaceChildren(el("section", { class: "block" },
    el("div", { class: "block-head" }, el("h2", {}, "New"), el("span", { class: "sub" }, "Latest releases")), newTrack));

  const byCat = new Map();
  for (const a of allApps) byCat.set(a.category, [...(byCat.get(a.category) || []), a]);
  // biggest categories first; tiny ones only appear in the Categories tab
  $("#rows").replaceChildren(...[...byCat].filter(([, apps]) => apps.length >= 3).sort((a, b) => b[1].length - a[1].length).map(([cat, apps]) => {
    const track = el("ul", { class: "row-track" }, ...apps.map((a) => tile(a)));
    track.style.setProperty("--rows", Math.min(3, apps.length));
    return el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, catLink(cat, catIcon(cat, 30), CATEGORY_LABEL[cat] || capitalize(cat))), el("span", { class: "sub" }, `${apps.length} app${apps.length === 1 ? "" : "s"}`)),
      track);
  }));

  // "All apps" is its own page; no numbers: there is no ranking yet (a numbered Charts list comes with real download data)
  $("#chart").replaceChildren(...newest.map((a) => tile(a)));
  $("#show-all").replaceChildren(`Show all ${allApps.length} apps `, el("span", { class: "chev", "aria-hidden": "true" }, "›"));
}

function renderSearch() {
  const q = $("#search").value.trim().toLowerCase();
  $("#browse").hidden = q !== "";
  $("#results").hidden = q === "";
  $("#discover-title").textContent = q ? "Search" : "Discover";
  if (!q) return;
  const words = q.split(/\s+/);
  const hits = allApps.filter((app) => {
    const hay = [app.name, app.subtitle, app.description, app.category, CATEGORY_LABEL[app.category], app.author, ...app.tags.map(tagLabel), ...behaviourOf(app).map((b) => BEHAVIOUR[b][2]),
      ...(app.editions || []).flatMap((e) => [e.app.name, e.label])].join(" ").toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  $("#results-title").textContent = `${hits.length} result${hits.length === 1 ? "" : "s"}`;
  $("#results-list").replaceChildren(...(hits.length ? hits.map((a) => tile(a)) : [el("li", { class: "empty" }, "No apps match your search.")]));
}

// ---------- detail view ----------
function editionPicker(app) {
  if (!app.editions) return null;
  const cur = app.editions.find((e) => e.id === app.edition);
  return el("section", { class: "editions" },
    el("div", { class: "seg", role: "tablist", "aria-label": "Edition" },
      ...app.editions.map((e) => el("button", { role: "tab", "aria-selected": String(e.id === app.edition),
        onclick: () => renderDetail(withEdition(app, e.id)) }, e.label))),
    cur.note ? el("p", { class: "ed-note" }, el("b", {}, `${cur.label}: `), cur.note) : null);
}
function detailView(app) {
  const stats = el("div", { class: "d-stats" },
    ratingStat(app),
    el("div", {}, catLink(app.category, el("small", {}, "Category"), catIcon(app.category, 28), el("span", {}, CATEGORY_LABEL[app.category] || capitalize(app.category)))),
    el("div", {}, el("small", {}, "Size"), el("b", {}, formatSize(app.size))),
    el("div", {}, el("small", {}, "Version"), el("b", {}, app.version || "–"), el("span", {}, app.released || "")),
  );
  const shots = app.screenshots.length
    ? el("div", {}, el("div", { class: "shots" }, ...app.screenshots.map((src, i) => el("img", { src, alt: `${app.name} screenshot ${i + 1}`, loading: "lazy" }))),
      app.auto_screenshots ? el("p", { class: "fineprint" }, "Screenshot taken automatically when the app was added. It shows the first screen only.") : null)
    : null;
  const beh = behaviourOf(app);
  const features = beh.length
    ? el("section", { class: "d-section" }, el("h3", {}, "In the chat"),
      el("div", { class: "features" }, ...beh.map((b) => {
        const [path, color, title, text] = BEHAVIOUR[b];
        const ic = el("span", { class: "fi", "aria-hidden": "true" });
        ic.style.setProperty("--c", color);
        ic.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path || CATEGORY_ICON.game[1]}"/></svg>`;
        return el("div", { class: "feature" }, ic, el("div", {}, el("b", {}, title), el("span", {}, text)));
      })),
      el("p", { class: "fineprint" }, "Found by scanning the app's code. Not yet checked by a reviewer."))
    : null;
  const tags = (app.tags || []).length
    ? el("div", { class: "chips" }, ...app.tags.map((t) => el("button", { class: "chip",
      onclick: () => CATEGORY_LABEL[t] ? openCategory(t) : (openSearch(), $("#search").value = tagLabel(t).toLowerCase(), renderSearch()) }, tagLabel(t))))
    : null;
  const shareBtn = shareApi["navigator.share"] && !env.probablyDeltaChatPicker
    ? el("button", { class: "share-btn", onclick: () => shareApp(app) }, "Share…")
    : null;
  if ((shareBtn || IOS_PWA) && app.size < PRELOAD_LIMIT && !preloaded.has(app.id)) preload(app);
  // Only what the rest of the page doesn't show already.
  const info = el("dl", { class: "info" },
    app.source_code_url ? el("div", {}, el("dt", {}, "Source code"), el("dd", {}, el("a", { href: app.source_code_url, class: "info-link" },
      new URL(app.source_code_url).hostname.replace(/^www\./, ""), el("span", { class: "chev", "aria-hidden": "true" }, "›")))) : null,
    app.license ? el("div", {}, el("dt", {}, "License"), el("dd", {}, app.license)) : null,
  );

  return [
    el("div", { class: "d-head" }, icon(app, 118),
      el("div", { class: "d-title" }, el("h1", { id: "d-name" }, app.name), el("p", {}, subtitleOf(app)),
        app.author ? authorLink(app.author, "d-dev") : null,
        el("div", { class: "d-actions" }, getButton(app, "solid"), favButton(app), shareBtn))),
    editionPicker(app),
    stats,
    shots,
    el("section", { class: "d-section" }, el("p", { class: "d-desc" }, capitalize(app.description)), tags),
    features,
    ratingSection(app),
    info.children.length ? el("section", { class: "d-section" }, el("h3", {}, "Information"), info) : null,
    app.author && developers[app.author] && developers[app.author].donate
      ? el("section", { class: "d-section support" },
        el("div", {}, el("b", {}, `Support ${app.author}`), el("span", { class: "muted" }, "Like this app? Chip in so the developer can keep building it.")),
        donateLink(app.author))
      : null,
  ];
}

// ---------- category links: open that category in the Categories tab ----------
function openCategory(cat) {
  go({ tab: "categories", cat });
}
function catLink(cat, ...children) {
  return el("button", { class: "cat-link", "aria-label": `Show all ${CATEGORY_LABEL[cat] || capitalize(cat)} apps`,
    onclick: (e) => { e.stopPropagation(); openCategory(cat); } }, ...children);
}

// ---------- developer page ----------
function authorLink(name, cls = "") {
  return el("button", { class: `author-link ${cls}`.trim(), onclick: () => openAuthor(name) }, name, el("span", { class: "chev", "aria-hidden": "true" }, "›"));
}
function authorProfileUrl(name) {
  const app = allApps.find((a) => a.author === name && a.source_code_url);
  if (!app) return null;
  const u = new URL(app.source_code_url);
  return `${u.origin}/${encodeURIComponent(name)}`;
}
const DONATE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-9.2-9.1C1.6 8 3.6 4.5 7.1 4.5c2 0 3.5 1.1 4.9 2.8 1.4-1.7 2.9-2.8 4.9-2.8 3.5 0 5.5 3.5 4.3 6.9-1.7 4.5-9.2 9.1-9.2 9.1Z"/></svg>';
function donateLink(name, cls = "donate-btn") {
  const url = developers[name] && developers[name].donate;
  if (!url) return null;
  const a = el("a", { class: cls, href: url, target: "_blank", rel: "noopener" });
  a.innerHTML = DONATE_ICON;
  a.append("Donate");
  a.addEventListener("click", () => note(`donate ${name}`));
  return a;
}
function authorView(name) {
  const apps = allApps.filter((a) => a.author === name);
  const cats = [...new Set(apps.map((a) => a.category))]; // primary only, so each app is listed once
  const profile = authorProfileUrl(name);
  return [
    el("div", { class: "a-head" },
      el("div", {}, el("small", { class: "muted" }, "Developer"), el("h1", { id: "a-name" }, name),
        el("p", { class: "muted" }, `${apps.length} app${apps.length === 1 ? "" : "s"}`),
        el("div", { class: "a-actions" }, donateLink(name),
          profile ? el("a", { class: "pill-btn ghost", href: profile }, new URL(profile).hostname.replace(/^www\./, "")) : null))),
    ...cats.map((cat) => el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, catLink(cat, catIcon(cat, 30), CATEGORY_LABEL[cat] || capitalize(cat)))),
      el("ol", { class: "chart plain" }, ...apps.filter((a) => a.category === cat).map((a) => tile(a))))),
  ];
}
function fillAuthor(name) {
  if (!allApps.some((a) => a.author === name)) return false;
  $("#author-body").replaceChildren(...authorView(name).filter(Boolean));
  return true;
}
function openAuthor(name) {
  go({ tab: nav.tab, cat: nav.cat, sheet: "author", author: name });
}

// ---------- favourites (local to this browser, no account) ----------
const FAV_KEY = "favourites";
function getFavs() {
  try { return JSON.parse(localStorage.getItem(FAV_KEY)) || []; } catch { return []; }
}
function setFavs(ids) {
  try { localStorage.setItem(FAV_KEY, JSON.stringify(ids)); } catch {}
  renderProfile();
}
const HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-9.2-9.1C1.6 8 3.6 4.5 7.1 4.5c2 0 3.5 1.1 4.9 2.8 1.4-1.7 2.9-2.8 4.9-2.8 3.5 0 5.5 3.5 4.3 6.9-1.7 4.5-9.2 9.1-9.2 9.1Z"/></svg>';
function favButton(app) {
  const b = el("button", { class: "fav-btn" });
  b.innerHTML = HEART;
  const sync = () => {
    const on = getFavs().includes(app.id);
    b.setAttribute("aria-pressed", String(on));
    b.setAttribute("aria-label", on ? `Remove ${app.name} from favourites` : `Add ${app.name} to favourites`);
  };
  b.addEventListener("click", () => {
    const favs = getFavs();
    setFavs(favs.includes(app.id) ? favs.filter((id) => id !== app.id) : [...favs, app.id]);
    sync();
  });
  sync();
  return b;
}

// ---------- tabs: Discover, Categories, Profile ----------
function showTab(name) {
  for (const v of document.querySelectorAll(".view")) v.hidden = v.id !== `view-${name}`;
  $("#footer").hidden = name !== "discover"; // Profile has its own About section
  for (const b of document.querySelectorAll(".tabbar button")) {
    if (b.dataset.tab === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
}
for (const b of document.querySelectorAll(".tabbar button")) {
  b.addEventListener("click", () => {
    const t = b.dataset.tab;
    // tapping the tab you're on, at its top level, just scrolls up; otherwise it goes to that tab's start
    if (t === nav.tab && !nav.sheet && !nav.cat) window.scrollTo({ top: 0, behavior: "smooth" });
    else go({ tab: t });
  });
}

function renderCategories() {
  const byCat = new Map();
  for (const a of allApps) for (const c of categoriesOf(a)) byCat.set(c, [...(byCat.get(c) || []), a]);
  $("#cat-grid").replaceChildren(...[...byCat].sort((a, b) => b[1].length - a[1].length).map(([cat, apps]) =>
    el("button", { class: "cat-card", onclick: () => go({ tab: "categories", cat }), style: `--c:${(CATEGORY_ICON[cat] || CATEGORY_ICON.other)[0]}` },
      catIcon(cat, 44),
      el("div", {}, el("b", {}, CATEGORY_LABEL[cat] || capitalize(cat)), el("br"), el("span", {}, `${apps.length} app${apps.length === 1 ? "" : "s"}`)),
      el("div", { class: "cat-apps" }, ...apps.slice(0, 3).map((a) => icon(a, 30))))));
}
function showCategory(cat) {
  $("#cat-grid").hidden = !!cat;
  $("#cat-list").hidden = !cat;
  $("#cat-bar").hidden = !cat;
  $("#view-categories").classList.toggle("in-cat", !!cat);
  $("#cat-bar-title").replaceChildren(...(cat ? [catIcon(cat, 22), CATEGORY_LABEL[cat] || capitalize(cat)] : []));
  $("#cat-title").replaceChildren(...(cat ? [catIcon(cat, 40), CATEGORY_LABEL[cat] || capitalize(cat)] : ["Categories"]));
  $("#cat-title").classList.toggle("with-icon", !!cat);
  if (cat) $("#cat-list").replaceChildren(...allApps.filter((a) => inCategory(a, cat)).map((a) => tile(a)));
}
$("#cat-back").addEventListener("click", () => back());
// the bar gets its glass background once the page scrolls, and the title once the big one is under the bar
function updateCatBar() {
  const bar = $("#cat-bar");
  if (bar.hidden) return;
  const barBottom = bar.getBoundingClientRect().bottom;
  bar.classList.toggle("scrolled", window.scrollY > 0);
  bar.classList.toggle("titled", $("#cat-title").getBoundingClientRect().bottom <= barBottom);
}
window.addEventListener("scroll", updateCatBar, { passive: true });

function renderMyRatings() {
  const rated = Object.entries(myRatings).map(([id, n]) => [findApp(id), n]).filter(([a]) => a);
  $("#p-ratings").hidden = !rated.length;
  $("#p-ratings-sum").textContent = `${rated.length} app${rated.length === 1 ? "" : "s"} rated`;
  $("#p-mine").hidden = $("#p-ratings").hidden && $("#p-reviews").hidden;
  $("#p-ratings-list").replaceChildren(...rated.map(([a, n]) => {
    const t = tile(a);
    t.querySelector(".tile-text").append(el("span", { class: "my-stars", "aria-label": `You gave ${n} stars` }, "★".repeat(n), el("i", {}, "★".repeat(5 - n))));
    return t;
  }));
}
function renderProfile() {
  renderMyRatings();
  renderMyReviews();
  // favourites saved before an app got editions point at an edition id
  const favs = [...new Set(getFavs().map((id) => allApps.find((a) => a.id === id || (a.editions && a.editions.some((e) => e.id === id)))))].filter(Boolean);
  $("#fav-list").replaceChildren(...(favs.length ? favs.map((a) => tile(a))
    : [el("li", { class: "empty" }, "Tap the heart on an app to save it here.")]));
}

// ---------- navigation ----------
// Every screen is one history entry: { tab, cat, sheet, app | author, d (depth), y (scroll) }.
// pushState only, no page loads, so it is safe in Delta Chat's picker. Back (the Back buttons,
// Escape, the system back gesture) always returns to exactly the previous screen and its scroll
// position. Sheets (app, developer, all apps, setup, ...) stack on top of the current tab; a
// category link opens that category in the Categories tab; tapping a tab goes to its start.
// each sheet scrolls in an inner .sheet-scroll, so its bar never moves with the content
for (const sh of document.querySelectorAll(".sheet")) {
  const scroll = el("div", { class: "sheet-scroll" });
  scroll.append(...[...sh.children].filter((c) => !c.classList.contains("sheet-bar")));
  sh.append(scroll);
}
const scrollBox = (id) => $(`#${id} .sheet-scroll`);
const SHEET_HASH = { setup: "#setup", test: "#test", allapps: "#all", webxdc: "#webxdc", signin: "#signin", write: "#write", myratings: "#my-ratings", myreviews: "#my-reviews" };
let nav = { tab: "discover", cat: null, sheet: null, d: 0 };
let openSheet = null;
function hashOf(s) {
  if (s.sheet === "detail") return `#app/${encodeURIComponent(s.app)}`;
  if (s.sheet === "author") return `#developer/${encodeURIComponent(s.author)}`;
  if (s.sheet) return SHEET_HASH[s.sheet] || `#${s.sheet}`;
  if (s.cat) return `#category/${encodeURIComponent(s.cat)}`;
  return s.tab === "discover" ? location.pathname + location.search : `#${s.tab}`;
}
function stateFromHash() {
  const h = location.hash;
  let m;
  if ((m = h.match(/^#app\/(.+)$/))) return { tab: "discover", sheet: "detail", app: decodeURIComponent(m[1]) };
  if ((m = h.match(/^#developer\/(.+)$/))) return { tab: "discover", sheet: "author", author: decodeURIComponent(m[1]) };
  if ((m = h.match(/^#category\/(.+)$/))) return { tab: "categories", cat: decodeURIComponent(m[1]) };
  if (h === "#categories" || h === "#profile") return { tab: h.slice(1) };
  for (const [id, hh] of Object.entries(SHEET_HASH)) if (h === hh) return { tab: "discover", sheet: id };
  return { tab: "discover" };
}
const scrollerOf = (s) => (s.sheet ? scrollBox(s.sheet) : document.scrollingElement);
function render(s, y = 0) {
  const full = { tab: "discover", cat: null, sheet: null, d: 0, ...s };
  if (full.sheet === "detail" && !fillDetail(full.app)) full.sheet = null;
  if (full.sheet === "author" && !fillAuthor(full.author)) full.sheet = null;
  nav = full;
  showTab(full.tab);
  showCategory(full.tab === "categories" ? full.cat : null);
  for (const sh of document.querySelectorAll(".sheet")) sh.hidden = sh.id !== full.sheet;
  document.body.classList.toggle("locked", !!full.sheet);
  openSheet = full.sheet;
  // set the scroll position after the target is visible, otherwise browsers ignore it
  scrollerOf(full).scrollTop = y;
  updateCatBar();
  if (full.sheet === "detail") showDetailBar(y > 140);
}
function go(next, { replace = false } = {}) {
  const s = { tab: "discover", cat: null, sheet: null, ...next, d: replace ? nav.d : nav.d + 1 };
  if (!replace) history.replaceState({ ...nav, y: scrollerOf(nav).scrollTop }, "", hashOf(nav));
  if (replace) history.replaceState(s, "", hashOf(s));
  else history.pushState(s, "", hashOf(s));
  render(s, 0);
}
function back() {
  if (nav.d > 0) return history.back();
  // opened straight from a link: go up one level instead of leaving the store
  if (nav.sheet) go({ tab: nav.tab, cat: nav.cat }, { replace: true });
  else if (nav.cat) go({ tab: "categories" }, { replace: true });
}
// kept for the buttons that open the plain sheets (setup, test, all apps, more about webxdc)
function showSheet(id) { go({ tab: nav.tab, cat: nav.cat, sheet: id }); }
const closeSheet = back;
window.addEventListener("popstate", (e) => {
  const st = e.state && e.state.tab ? e.state : { ...stateFromHash(), d: 0 };
  render(st, st.y || 0);
});
// links like …/#app/md-docs pasted into an already open store
window.addEventListener("hashchange", () => {
  if (history.state && history.state.tab) return; // our own history entry, popstate handles it
  const s = { ...stateFromHash(), d: nav.d + 1 };
  history.replaceState(s, "", hashOf(s));
  render(s, 0);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if ($("#dock").classList.contains("searching")) return closeSearch();
  if (nav.sheet || nav.cat || nav.d > 0) back();
});

function renderDetail(app) {
  const y = scrollBox("detail").scrollTop;
  $("#detail-body").replaceChildren(...detailView(app).filter(Boolean));
  $("#d-get-mini").href = app.xdc;
  scrollBox("detail").scrollTop = y;
}
function fillDetail(id) {
  const app = findApp(id);
  if (!app) return false;
  $("#detail-body").replaceChildren(...detailView(app).filter(Boolean));
  $("#d-get-mini").href = app.xdc;
  $("#d-bar-icon").replaceChildren(icon(app, 30));
  return true;
}
function openDetail(id) {
  go({ tab: nav.tab, cat: nav.cat, sheet: "detail", app: id });
}
// once the big header scrolls away, the bar shows the app icon in the middle and a small Get, like the App Store
function showDetailBar(on) {
  $("#d-get-mini").classList.toggle("show", on);
  $("#d-bar-icon").classList.toggle("show", on);
}
scrollBox("detail").addEventListener("scroll", () => showDetailBar(scrollBox("detail").scrollTop > 140));
$("#d-get-mini").addEventListener("click", (e) => {
  note("get (mini button)");
  // same as the big Get button (which knows the chosen edition)
  if (IOS_PWA && navigator.share) { e.preventDefault(); $("#detail .d-actions a.get").click(); }
});
$("#detail-back").addEventListener("click", back);
for (const b of document.querySelectorAll("[data-close]")) b.addEventListener("click", back);

let appsLoadedResolve;
const appsLoaded = new Promise((r) => { appsLoadedResolve = r; });
async function loadApps() {
  try {
    const res = await fetch("apps.json", { cache: "no-cache" });
    const data = await res.json();
    allApps = groupEditions(data.apps);
    developers = data.developers || {};
    renderHome();
    renderCategories();
    renderProfile();
    setupShareLab(data.apps);
    // the first screen comes from the address (deep links like #app/md-docs or #category/game)
    const start = history.state && history.state.tab ? history.state : { ...stateFromHash(), d: 0 };
    render(start, start.y || 0);
    history.replaceState(nav, "", hashOf(nav)); // nav, not start: an unknown app id falls back to its tab
  } catch (e) {
    $("#chart").replaceChildren(el("li", { class: "empty" }, "Could not load apps."));
    note(`apps.json: ${e}`);
  } finally {
    appsLoadedResolve(); // the account still loads without the app list
  }
}

// ---------- share lab: find out which share payload makes Delta Chat show up ----------
const SHARE_VARIANTS = [
  ["file webxdc+zip", (blob, app) => ({ files: [new File([blob], `${app.id}.xdc`, { type: "application/webxdc+zip" })] })],
  ["file octet-stream", (blob, app) => ({ files: [new File([blob], `${app.id}.xdc`, { type: "application/octet-stream" })] })],
  ["file zip", (blob, app) => ({ files: [new File([blob], `${app.id}.xdc`, { type: "application/zip" })] })],
  ["file + title", (blob, app) => ({ files: [new File([blob], `${app.id}.xdc`, { type: "application/webxdc+zip" })], title: app.name })],
  ["url of .xdc", (blob, app) => ({ url: new URL(app.xdc, location.href).href })],
];
let labBlob = null;
async function setupShareLab(apps) {
  if (!shareApi["navigator.share"] || env.probablyDeltaChatPicker) return;
  const app = apps.find((a) => a.id === "ordered-shopping-list") || apps.reduce((a, b) => (a.size <= b.size ? a : b));
  try {
    labBlob = await (await fetch(app.xdc)).blob();
  } catch (e) {
    note(`share lab: ${e}`);
    return;
  }
  const box = $("#share-lab-buttons");
  for (const [label, make] of SHARE_VARIANTS) {
    const b = document.createElement("button");
    b.className = "secondary small";
    b.textContent = label;
    b.addEventListener("click", async () => {
      const data = make(labBlob, app);
      const can = navigator.canShare ? navigator.canShare(data) : "n/a";
      try {
        await navigator.share(data);
        note(`lab ${label}: canShare=${can}, shared (which app? did it arrive as a working app?)`);
      } catch (e) {
        note(`lab ${label}: canShare=${can}, ${e.name}: ${e.message}`);
      }
    });
    box.append(b);
  }
  $("#share-lab").hidden = false;
}

// ---------- copy helpers ----------
async function copy(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Copied";
  } catch {
    // Clipboard API is often blocked in WebViews: fall back to selecting the text.
    const r = document.createRange();
    r.selectNodeContents(btn.previousElementSibling);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    btn.textContent = "Selected, copy manually";
  }
}

// ---------- install ----------
let deferredPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  $("#install").hidden = false;
  $("#install-box").hidden = false;
});
$("#install").addEventListener("click", async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  const { outcome } = await deferredPrompt.userChoice;
  note(`install prompt: ${outcome}`);
  deferredPrompt = null;
  $("#install").hidden = true;
});
window.addEventListener("appinstalled", () => note("installed as PWA"));
if (env.isIOS && !env.standalone && !env.iosWebView) {
  $("#ios-install").hidden = false;
  $("#install-box").hidden = false;
}

// ---------- setup sheet ----------
function setupSetup() {
  const mine = env.isAndroid || env.isIOS ? "mobile" : "desktop";
  document.querySelector(`.platform[data-platform="${mine}"]`).classList.add("mine");
  // The banner shows in the browser while the store isn't installed as an app;
  // inside Delta Chat's app picker it would make no sense.
  $("#setup-banner").hidden = env.probablyDeltaChatPicker || env.standalone;
  const open = () => showSheet("setup", { sheet: "setup", hash: "#setup" });
  $("#setup-banner").addEventListener("click", open);
  $("#open-setup").addEventListener("click", open);
  $("#open-test").addEventListener("click", () => showSheet("test", { sheet: "test", hash: "#test" }));
  $("#p-setup").addEventListener("click", open);
  $("#p-setup-end").addEventListener("click", open);
  $("#p-test").addEventListener("click", () => showSheet("test", { sheet: "test", hash: "#test" }));
  $("#show-all").addEventListener("click", () => showSheet("allapps"));
  $("#p-webxdc").addEventListener("click", () => showSheet("webxdc", { sheet: "webxdc", hash: "#webxdc" }));
  if (env.probablyDeltaChatPicker) {
    $("#p-setup").closest("li").hidden = true;
    $("#p-setup-end").hidden = true;
  }
  if (env.probablyDeltaChatPicker) $("#open-setup").hidden = true;
}

// ---------- init ----------
const pickerUrl = new URL("./", location.href).href;
$("#picker-url").textContent = pickerUrl;
$("#copy-url").addEventListener("click", (e) => copy(pickerUrl, e.target));
$("#copy-report").addEventListener("click", (e) => copy($("#report").textContent, e.target));
$("#search").addEventListener("input", renderSearch);

// ---------- search button that morphs into a search field ----------
function openSearch() {
  if (!$("#dock").classList.contains("searching")) {
    if (nav.tab !== "discover" || nav.sheet || nav.cat) go({ tab: "discover" });
    $("#dock").classList.add("searching");
    $("#search").tabIndex = 0;
    $("#search-close").tabIndex = 0;
  }
  $("#search").focus();
}
function closeSearch() {
  $("#dock").classList.remove("searching");
  $("#search").value = "";
  $("#search").tabIndex = -1;
  $("#search-close").tabIndex = -1;
  $("#search").blur();
  renderSearch();
}
$("#search-open").addEventListener("click", openSearch);
$("#search-close").addEventListener("click", closeSearch);
$("#search").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closeSearch(); } });
// while searching, the collapsed tab button ends the search
$(".tabbar").addEventListener("click", (e) => {
  if ($("#dock").classList.contains("searching")) { e.stopPropagation(); closeSearch(); }
}, true);
// ---------- account: sign in with Delta Chat or a Fediverse account ----------
// The service (server/) does the signing in; this static page only keeps the store token it hands back
// and sends it as a header. Without a service configured, sign-in stays switched off.
const SERVICE = (document.querySelector('meta[name="xdcstore-service"]')?.content || "").replace(/\/+$/, "");
const TOKEN_KEY = "xs_token";
let me = null; // { name, handle, instance, role } once signed in
let loginError = null;
let signinFrom = "";
function storeToken() { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } }
function setStoreToken(t) {
  try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch {}
  if (!t) { me = null; renderAccount(); }
}
async function svc(path, { method = "GET", body } = {}) {
  const t = storeToken();
  const headers = {};
  if (t) headers.authorization = `Bearer ${t}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(SERVICE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) { setStoreToken(null); const e = new Error("Please sign in again."); e.status = 401; throw e; }
  const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
// Coming back from a login: the token (or an error) is in the fragment, which no server ever sees.
// Put the address back to the screen the person was on.
(function takeLoginFragment() {
  const m = location.hash.match(/^#xs_(token|error)=(.*)$/);
  if (!m) return;
  let back = "";
  try { back = sessionStorage.getItem("xs_back") || ""; sessionStorage.removeItem("xs_back"); } catch {}
  history.replaceState(null, "", location.pathname + location.search + back);
  if (m[1] === "token") setStoreToken(m[2]);
  else loginError = decodeURIComponent(m[2]);
})();
function openSignIn(why) {
  if (!SERVICE) return;
  signinFrom = location.hash.startsWith("#signin") ? signinFrom : location.hash;
  $("#signin-why").textContent = why || "To rate and review apps. No password and no email.";
  $("#signin-error").hidden = !loginError;
  $("#signin-error").textContent = loginError || "";
  loginError = null;
  try { $("#si-instance").value = localStorage.getItem("xs_instance") || ""; } catch {}
  showSheet("signin");
}
function startLogin(kind, instance) {
  try {
    sessionStorage.setItem("xs_back", signinFrom);
    if (instance) localStorage.setItem("xs_instance", instance);
  } catch {}
  const q = new URLSearchParams({ return_to: location.origin + location.pathname });
  if (instance) q.set("instance", instance);
  location.href = `${SERVICE}/auth/${kind}?${q}`;
}
$("#si-dc").addEventListener("click", () => startLogin("deltachat"));
$("#si-fedi").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#si-instance").value.trim();
  if (v) startLogin("fediverse", v);
});
async function signOut() {
  try { await svc("/api/logout", { method: "POST" }); } catch {}
  setStoreToken(null);
}
function renderAccount() {
  const card = $("#signin-card");
  const on = !!SERVICE;
  $("#p-signin-dc").disabled = !on;
  $("#p-signin-fedi").disabled = !on;
  $("#p-signin-soon").hidden = on;
  $("#p-soon-ratings").hidden = on;
  $("#p-soon-reviews").hidden = on;
  card.classList.toggle("signed-in", !!me);
  const avatar = card.querySelector(".signin-avatar");
  const text = card.querySelector(".signin-text");
  const buttons = card.querySelector(".signin-buttons");
  if (!me) {
    avatar.textContent = "";
    avatar.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Zm0 2c-4.4 0-8 2.2-8 5v2h16v-2c0-2.8-3.6-5-8-5Z"/></svg>';
    text.replaceChildren(el("b", {}, "Sign in to rate and review"),
      el("span", { class: "muted" }, "With Delta Chat or your Fediverse account. No password, no email."));
    buttons.hidden = false;
    $("#p-staff").hidden = true;
    $("#p-show-handle").hidden = true;
    return;
  }
  avatar.textContent = (me.name.trim()[0] || "?").toUpperCase();
  text.replaceChildren(el("b", {}, me.name), el("span", { class: "muted" }, me.handle || "Signed in with Delta Chat"));
  const toggle = $("#p-show-handle");
  toggle.hidden = !me.handle; // Delta Chat has no handle to show
  if (me.handle) {
    const box = toggle.querySelector("input");
    box.checked = !!me.show_handle;
    box.onchange = async () => {
      try { await svc("/api/me", { method: "PUT", body: { show_handle: box.checked } }); me.show_handle = box.checked; }
      catch (e) { box.checked = !box.checked; note(`setting: ${e.message}`); }
    };
  }
  buttons.hidden = true;
  const staff = me.role === "reviewer" || me.role === "moderator";
  $("#p-staff").hidden = !staff;
  if (staff) {
    $("#p-staff-list").replaceChildren(
      me.role === "reviewer" ? el("li", {}, el("a", { href: `${SERVICE}/review` }, el("span", { class: "mi" }, "✓"),
        el("span", {}, el("b", {}, "Review submissions"), el("span", { class: "muted" }, "New apps and updates waiting for a reviewer")), el("span", { class: "chev" }, "›"))) : null,
      el("li", {}, el("a", { href: `${SERVICE}/moderate` }, el("span", { class: "mi" }, "⚑"),
        el("span", {}, el("b", {}, "Moderate reviews"), el("span", { class: "muted" }, "Written reviews waiting to be checked")), el("span", { class: "chev" }, "›"))));
  }
}
$("#p-signin-dc").addEventListener("click", () => openSignIn());
$("#p-signin-fedi").addEventListener("click", () => { openSignIn(); setTimeout(() => $("#si-instance").focus(), 50); });
$("#p-signout").addEventListener("click", signOut);
async function loadMe() {
  renderAccount();
  if (!SERVICE || !storeToken()) return;
  try {
    me = await svc("/api/me");
    renderAccount();
    await appsLoaded;
    accountChanged();
  } catch (e) { note(`account: ${e.message}`); }
}
// other parts (ratings, reviews) hook in here
const accountHooks = [];
function accountChanged() { for (const f of accountHooks) f(); }
if (loginError) setTimeout(() => openSignIn(), 0);

// ---------- ratings: averages from the static export, your own rating through the service ----------
// Reading needs no service at all: the averages are a JSON file (ratings.json) the service exports.
const PUBLIC = (document.querySelector('meta[name="xdcstore-public"]')?.content || (SERVICE ? `${SERVICE}/public` : "")).replace(/\/+$/, "");
let ratings = {};   // app id -> { count, average, histogram }
let myRatings = {}; // app id -> stars, once signed in
let justRated = null;
function starRow(value, label) {
  const pct = Math.max(0, Math.min(100, (value / 5) * 100));
  return el("span", { class: "stars", role: "img", "aria-label": label || `${value} out of 5 stars` },
    el("span", { class: "s-bg", "aria-hidden": "true" }, "★★★★★"),
    el("span", { class: "s-fg", "aria-hidden": "true", style: `width:${pct}%` }, "★★★★★"));
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function tileRating(app) {
  const r = ratings[app.id];
  return r && r.count ? el("span", { class: "tile-rating" }, el("i", { "aria-hidden": "true" }, "★"), ` ${r.average.toFixed(1)}`, el("small", {}, ` (${r.count})`)) : null;
}
function ratingStat(app) {
  if (!PUBLIC) return null;
  const r = ratings[app.id];
  const go = () => document.getElementById("ratings")?.scrollIntoView({ behavior: "smooth", block: "start" });
  return el("div", {}, el("button", { class: "stat-link", onclick: go, "aria-label": "Show ratings" },
    el("small", {}, r && r.count ? plural(r.count, "rating") : "Ratings"),
    el("b", {}, r && r.count ? r.average.toFixed(1) : "–"),
    r && r.count ? starRow(r.average) : el("span", {}, "None yet")));
}
function ratingSection(app) {
  if (!PUBLIC) return null;
  const r = ratings[app.id];
  const mine = myRatings[app.id] || 0;
  const summary = r && r.count
    ? el("div", { class: "r-sum" },
      el("div", { class: "r-avg" }, el("b", {}, r.average.toFixed(1)), el("span", {}, "out of 5")),
      el("div", { class: "r-bars", "aria-hidden": "true" }, ...[5, 4, 3, 2, 1].map((n) =>
        el("div", { class: "r-bar" }, el("span", { class: "r-n" }, "★".repeat(n)),
          el("span", { class: "r-track" }, el("span", { style: `width:${r.count ? (r.histogram[n - 1] / r.count) * 100 : 0}%` }))))),
      el("p", { class: "r-count" }, plural(r.count, "rating")))
    : el("p", { class: "muted r-none" }, "No ratings yet.");
  const buttons = el("div", { class: "r-stars", role: "group", "aria-label": `Rate ${app.name}` },
    ...[1, 2, 3, 4, 5].map((n) => el("button", { class: n <= mine ? "on" : "", "aria-label": plural(n, "star"),
      "aria-pressed": String(n === mine), onclick: () => rateApp(app, n) }, "★")));
  const rate = el("div", { class: "r-rate" },
    el("span", { class: "r-label" }, mine ? "Your rating" : "Tap to rate"), buttons,
    mine ? el("button", { class: "linklike r-remove", onclick: () => rateApp(app, 0) }, "Remove") : null);
  const thanks = justRated === app.id
    ? el("p", { class: "r-thanks", role: "status" }, "Thanks! The average above updates within a few minutes.",
      me && me.instance && me.instance !== "deltachat"
        ? el("a", { class: "r-share", href: `https://${me.instance}/share?text=${encodeURIComponent(
          `I gave ${app.name} ${"★".repeat(mine)} in the xdc store: ${location.origin}${location.pathname}#app/${app.id}`)}`, target: "_blank", rel: "noopener" },
        `Share on ${me.instance}`) : null)
    : null;
  return el("section", { class: "d-section ratings", id: "ratings" },
    el("h3", {}, "Ratings & Reviews"), summary, rate, thanks, myReviewRow(app), reviewList(app));
}
async function rateApp(app, stars) {
  if (!me) {
    try { sessionStorage.setItem("xs_pending_rating", JSON.stringify({ app: app.id, stars })); } catch {}
    return openSignIn(`Sign in to rate ${app.name}. No password and no email.`);
  }
  try {
    if (stars) await svc(`/api/ratings/${encodeURIComponent(app.id)}`, { method: "PUT", body: { stars } });
    else await svc(`/api/ratings/${encodeURIComponent(app.id)}`, { method: "DELETE" });
    if (stars) myRatings[app.id] = stars; else delete myRatings[app.id];
    justRated = stars ? app.id : null;
  } catch (e) {
    if (e.status === 401) return openSignIn(`Sign in again to rate ${app.name}.`);
    note(`rating: ${e.message}`);
  }
  refreshRatings();
}
function refreshRatings() {
  if (!allApps.length) return;
  renderHome();
  renderCategories();
  renderProfile();
  if (nav.sheet === "detail" && findApp(nav.app)) renderDetail(findApp(nav.app));
}
async function loadRatings() {
  if (!PUBLIC) return;
  try {
    const data = await (await fetch(`${PUBLIC}/ratings.json`, { cache: "no-cache" })).json();
    ratings = data.apps || {};
    refreshRatings();
  } catch (e) { note(`ratings.json: ${e}`); }
}
accountHooks.push(async () => {
  try {
    myRatings = await svc("/api/ratings/mine");
    // a star tapped before signing in
    const pending = JSON.parse(sessionStorage.getItem("xs_pending_rating") || "null");
    sessionStorage.removeItem("xs_pending_rating");
    const app = pending && findApp(pending.app);
    if (app) await rateApp(app, pending.stars);
    else refreshRatings();
  } catch (e) { note(`my ratings: ${e.message}`); }
});
loadRatings();

// ---------- written reviews: published ones from the static export, your own through the service ----------
let myReviews = {};      // app id -> { id, body, stars, status, reason, note }
const appReviews = {};   // app id -> published reviews (loaded when the app page opens)
const REVIEW_STATUS = { pending: "Waiting for a moderator", approved: "Published", rejected: "Not published" };
const REJECT_TEXT = { spam: "it looked like spam or advertising", "off-topic": "it wasn't about the app", abusive: "it was abusive",
  "personal-data": "it had personal details in it", other: "of something else" };
function fmtDate(t) { return new Date(t * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); }
function myReviewRow(app) {
  const r = myReviews[app.id];
  if (!r) return el("button", { class: "r-write", onclick: () => openWrite(app) },
    el("span", { "aria-hidden": "true" }, "✎"), "Write a review");
  return el("div", { class: `my-review ${r.status}` },
    el("div", { class: "mr-head" }, el("b", {}, "Your review"), el("span", { class: `st ${r.status}` }, REVIEW_STATUS[r.status])),
    el("p", { class: "mr-body" }, r.body),
    r.status === "rejected" ? el("p", { class: "mr-why" }, `A moderator didn't publish it because ${REJECT_TEXT[r.reason] || REJECT_TEXT.other}.`, r.note ? ` “${r.note}”` : "") : null,
    el("button", { class: "linklike r-edit", onclick: () => openWrite(app) }, "Edit"));
}
function reviewCard(rv) {
  const body = el("p", { class: "rv-body" }, rv.body);
  return el("li", { class: "rv" },
    el("div", { class: "rv-head" }, rv.stars ? el("span", { class: "rv-stars", "aria-label": plural(rv.stars, "star") }, "★".repeat(rv.stars), el("i", {}, "★".repeat(5 - rv.stars))) : null,
      el("span", { class: "rv-date" }, fmtDate(rv.date))),
    body,
    el("div", { class: "rv-foot" }, el("span", { class: "rv-who" }, el("b", {}, rv.name), rv.handle ? el("span", {}, ` ${rv.handle}`) : null),
      SERVICE && !Object.values(myReviews).some((r) => r.id === rv.id) ? el("button", { class: "rv-report", "aria-label": `Report review by ${rv.name}`, onclick: (e) => reportReview(rv, e.currentTarget) }, "Report") : null),
    helpfulButton(rv));
}
// "Helpful": one per reader, sorts the reviews (the export orders by it)
let myHelpful = new Set();
function helpfulButton(rv) {
  if (!SERVICE) return rv.helpful ? el("span", { class: "rv-helpful-n" }, `${plural(rv.helpful, "person", "people")} found this helpful`) : null;
  const own = Object.values(myReviews).some((r) => r.id === rv.id);
  const on = myHelpful.has(rv.id);
  const n = (rv.helpful || 0) + (on && !rv._counted ? 1 : 0) - (!on && rv._counted ? 1 : 0);
  const label = n ? `Helpful · ${n}` : "Helpful";
  if (own) return n ? el("span", { class: "rv-helpful-n" }, `${plural(n, "person", "people")} found this helpful`) : null;
  return el("button", { class: `rv-helpful${on ? " on" : ""}`, "aria-pressed": String(on), onclick: () => toggleHelpful(rv) },
    el("span", { "aria-hidden": "true" }, "👍"), label);
}
async function toggleHelpful(rv) {
  if (!me) return openSignIn("Sign in to mark reviews as helpful.");
  const on = !myHelpful.has(rv.id);
  try {
    await svc(`/api/reviews/${rv.id}/helpful`, { method: "POST", body: { on } });
    on ? myHelpful.add(rv.id) : myHelpful.delete(rv.id);
    refreshRatings();
  } catch (e) { note(`helpful: ${e.message}`); }
}
function reviewList(app) {
  const list = appReviews[app.id];
  if (!list) {
    if (ratings[app.id]?.reviews) loadAppReviews(app);
    return null;
  }
  if (!list.length) return null;
  return el("div", { class: "rv-wrap" }, el("h4", {}, plural(list.length, "review")), el("ul", { class: "rv-list" }, ...list.map(reviewCard)));
}
async function loadAppReviews(app) {
  appReviews[app.id] = [];
  try {
    const data = await (await fetch(`${PUBLIC}/reviews/${encodeURIComponent(app.id)}.json`, { cache: "no-cache" })).json();
    appReviews[app.id] = (data.reviews || []).map((r) => ({ ...r, _counted: myHelpful.has(r.id) }));
    if (nav.sheet === "detail" && findApp(nav.app)?.id === app.id) renderDetail(findApp(nav.app));
  } catch (e) { note(`reviews: ${e}`); }
}
async function reportReview(rv, btn) {
  if (!me) return openSignIn("Sign in to report a review.");
  const reasons = [["spam", "Spam or advertising"], ["abusive", "Abusive or hateful"], ["off-topic", "Not about the app"], ["personal-data", "Personal data"], ["other", "Something else"]];
  const pick = el("div", { class: "rv-reasons", role: "group", "aria-label": "Why?" },
    el("span", {}, "Why?"), ...reasons.map(([k, label]) => el("button", { onclick: async () => {
      try {
        await svc(`/api/reviews/${rv.id}/report`, { method: "POST", body: { reason: k } });
        pick.replaceWith(el("span", { class: "rv-reported", role: "status" }, "Thanks, a moderator will look at it."));
      } catch (e) { pick.replaceWith(el("span", { class: "rv-reported" }, e.message)); }
    } }, label)));
  btn.closest(".rv").append(pick);
  btn.remove();
}
let writing = null, writeStars = 0;
function drawWriteStars() {
  $("#w-stars").replaceChildren(...[1, 2, 3, 4, 5].map((n) => el("button", { type: "button", role: "radio", "aria-checked": String(n === writeStars),
    "aria-label": plural(n, "star"), class: n <= writeStars ? "on" : "", onclick: () => { writeStars = n; drawWriteStars(); } }, "★")));
}
function openWrite(app) {
  if (!me) {
    try { sessionStorage.setItem("xs_pending_write", app.id); } catch {}
    return openSignIn(`Sign in to review ${app.name}. No password and no email.`);
  }
  writing = app;
  const mine = myReviews[app.id];
  writeStars = mine?.stars || myRatings[app.id] || 0;
  $("#w-app").replaceChildren(icon(app, 44), el("div", {}, el("b", {}, app.name), el("span", { class: "muted" }, subtitleOf(app))));
  $("#write-title").textContent = mine ? "Edit your review" : "Write a review";
  $("#w-body").value = mine?.body || "";
  $("#w-count").textContent = `${$("#w-body").value.length} / 2000`;
  $("#w-error").hidden = true;
  $("#w-delete").hidden = !mine;
  drawWriteStars();
  showSheet("write");
}
$("#w-body").addEventListener("input", () => { $("#w-count").textContent = `${$("#w-body").value.length} / 2000`; });
$("#w-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = (t) => { $("#w-error").textContent = t; $("#w-error").hidden = false; };
  if (!writeStars) return err("Pick 1 to 5 stars.");
  const body = $("#w-body").value.trim();
  try {
    await svc(`/api/reviews/${encodeURIComponent(writing.id)}`, { method: "PUT", body: { stars: writeStars, body } });
    myRatings[writing.id] = writeStars;
    myReviews[writing.id] = { body, stars: writeStars, status: "pending" };
    back();
    refreshRatings();
  } catch (x) { err(x.message); }
});
$("#w-delete").addEventListener("click", async () => {
  try {
    await svc(`/api/reviews/${encodeURIComponent(writing.id)}`, { method: "DELETE" });
    delete myReviews[writing.id];
    back();
    refreshRatings();
  } catch (x) { $("#w-error").textContent = x.message; $("#w-error").hidden = false; }
});
function renderMyReviews() {
  const list = Object.entries(myReviews).map(([id, r]) => [findApp(id), r]).filter(([a]) => a);
  $("#p-reviews").hidden = !list.length;
  const waiting = list.filter(([, r]) => r.status === "pending").length;
  const declined = list.filter(([, r]) => r.status === "rejected").length;
  $("#p-reviews-sum").textContent = [`${list.length} review${list.length === 1 ? "" : "s"}`,
    waiting ? `${waiting} waiting` : "", declined ? `${declined} not published` : ""].filter(Boolean).join(" · ");
  $("#p-mine").hidden = $("#p-ratings").hidden && $("#p-reviews").hidden;
  $("#p-reviews-list").replaceChildren(...list.map(([a, r]) => el("li", {},
    el("button", { onclick: () => openDetail(a.id) }, icon(a, 40),
      el("span", {}, el("b", {}, a.name), el("span", { class: "muted" }, r.body)),
      el("span", { class: `st ${r.status}` }, REVIEW_STATUS[r.status])))));
}
accountHooks.push(async () => {
  try {
    const { reviews } = await svc("/api/reviews/mine");
    myReviews = Object.fromEntries(reviews.map((r) => [r.app_id, r]));
    myHelpful = new Set((await svc("/api/helpful/mine")).reviews);
    for (const list of Object.values(appReviews)) for (const r of list) r._counted = myHelpful.has(r.id);
    refreshRatings();
    const pending = sessionStorage.getItem("xs_pending_write");
    sessionStorage.removeItem("xs_pending_write");
    const app = pending && findApp(pending);
    if (app) openWrite(app);
  } catch (e) { note(`my reviews: ${e.message}`); }
});

$("#p-ratings-row").addEventListener("click", () => showSheet("myratings"));
$("#p-reviews-row").addEventListener("click", () => showSheet("myreviews"));

loadMe();

// iOS (and Android Chrome) draw the keyboard over the page without shrinking it, so the fixed dock
// with the search field would sit under the keyboard. The visual viewport is the part still visible:
// lift the dock by the height the keyboard covers.
function fitDockToKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const covered = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  const kb = covered > 80 ? covered : 0; // ignore small changes such as Safari's toolbar collapsing
  document.documentElement.style.setProperty("--kb", kb + "px");
  document.documentElement.classList.toggle("keyboard", kb > 0);
}
window.visualViewport?.addEventListener("resize", fitDockToKeyboard);
window.visualViewport?.addEventListener("scroll", fitDockToKeyboard);
$("#search").addEventListener("blur", () => setTimeout(fitDockToKeyboard, 300));
setupSetup();

// Skip the service worker inside Delta Chat's picker: there all requests are
// proxied by the app, and an offline cache adds nothing but confusion.
if ("serviceWorker" in navigator && !env.probablyDeltaChatPicker) {
  navigator.serviceWorker.register("sw.js").catch((e) => note(`service worker failed: ${e}`));
}

renderReport();
loadApps();
