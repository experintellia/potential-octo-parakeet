// xdc store: plain JS, no build step.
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

function tagEl(text, cls) {
  const s = document.createElement("span");
  s.className = "tag" + (cls ? ` ${cls}` : "");
  s.textContent = text;
  if (cls === "detected") s.title = "detected from webxdc API usage in the app's code";
  return s;
}

function formatSize(bytes) {
  const kb = bytes / 1024;
  return kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(kb))} KB`;
}

function appItem(app) {
  const li = document.createElement("li");
  li.className = "app";

  const main = document.createElement("div");
  main.className = "app-main";

  const img = document.createElement("img");
  img.src = app.icon || "icons/icon-192.png";
  img.alt = "";
  img.loading = "lazy";

  // The text area toggles details. It's a button-like div, not a link: no navigation in the picker.
  const text = document.createElement("div");
  text.className = "app-text";
  text.tabIndex = 0;
  text.setAttribute("role", "button");
  text.setAttribute("aria-expanded", "false");
  const h = document.createElement("h3");
  h.textContent = app.name;
  const p = document.createElement("p");
  p.className = "desc";
  p.textContent = app.description;
  const tags = document.createElement("div");
  tags.className = "tags";
  tags.append(tagEl(app.category, "cat"));
  for (const t of app.tags) tags.append(tagEl(t));
  for (const t of app.detected_tags) tags.append(tagEl(t, "detected"));
  text.append(h, p, tags);
  const toggle = () => {
    const open = li.classList.toggle("open");
    text.setAttribute("aria-expanded", String(open));
  };
  text.addEventListener("click", toggle);
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
  });

  // Plain link, no `download` attribute: Delta Chat's picker intercepts navigations to *.xdc.
  const get = document.createElement("a");
  get.className = "get";
  get.href = app.xdc;
  get.textContent = "Get";
  get.setAttribute("aria-label", `Get ${app.name}`);
  get.addEventListener("click", () => note(`get ${app.id}: tapped link ${app.xdc}`));

  main.append(img, text, get);

  const details = document.createElement("div");
  details.className = "details";
  const meta = document.createElement("div");
  meta.textContent = [app.version, app.released, formatSize(app.size)].filter(Boolean).join(" · ");
  details.append(meta);
  const actions = document.createElement("div");
  actions.className = "actions";
  if (app.source_code_url) {
    const src = document.createElement("a");
    src.href = app.source_code_url;
    src.textContent = "Source code";
    actions.append(src);
  }
  if (shareApi["navigator.share"] && !env.probablyDeltaChatPicker) {
    const share = document.createElement("button");
    share.className = "secondary small";
    share.textContent = "Share…";
    share.addEventListener("click", () => shareApp(app));
    actions.append(share);
    // Big apps aren't preloaded (Data Dealer HQ is ~14 MiB); for those, Share fetches on tap,
    // which Chrome usually tolerates and Safari may reject for lack of a fresh user gesture.
    if (app.size < PRELOAD_LIMIT) preload(app);
  }
  details.append(actions);

  li.append(main, details);
  return li;
}

// ---------- catalog view: search + category filter ----------
let allApps = [];
let category = "all";

function matches(app, q) {
  if (category !== "all" && app.category !== category) return false;
  if (!q) return true;
  const hay = [app.name, app.description, app.category, ...app.tags, ...app.detected_tags].join(" ").toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

function renderApps() {
  const q = $("#search").value.trim().toLowerCase();
  const filtering = q !== "" || category !== "all";
  const shown = allApps.filter((a) => matches(a, q));
  // Editor's picks get their own section when browsing; while filtering, one combined list.
  const picks = filtering ? [] : shown.filter((a) => a.featured);
  const rest = filtering ? shown : shown.filter((a) => !a.featured);

  $("#picks-section").hidden = picks.length === 0;
  $("#picks").replaceChildren(...picks.map(appItem));
  $("#all-title").textContent = filtering ? `${shown.length} result${shown.length === 1 ? "" : "s"}` : "All apps";
  const list = $("#apps");
  if (rest.length) list.replaceChildren(...rest.map(appItem));
  else {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No apps match.";
    list.replaceChildren(li);
  }
}

function renderCategories() {
  const cats = ["all", ...new Set(allApps.map((a) => a.category))];
  $("#categories").replaceChildren(...cats.map((c) => {
    const b = document.createElement("button");
    b.className = "chip";
    b.textContent = c;
    b.setAttribute("aria-pressed", String(c === category));
    b.addEventListener("click", () => {
      category = c;
      for (const x of $("#categories").children) x.setAttribute("aria-pressed", String(x === b));
      renderApps();
    });
    return b;
  }));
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

async function loadApps() {
  try {
    const res = await fetch("apps.json", { cache: "no-cache" });
    const data = await res.json();
    allApps = data.apps;
    renderCategories();
    renderApps();
    setupShareLab(data.apps);
  } catch (e) {
    $("#apps").innerHTML = '<li class="empty">Could not load apps.</li>';
    note(`apps.json: ${e}`);
  }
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
if (env.isIOS && !env.standalone && !env.iosWebView) $("#ios-install").hidden = false;

// ---------- setup banner ----------
// Shown in the browser, not inside Delta Chat's picker. Hidden by default once the store
// is installed as an app or the banner was dismissed; the footer link brings it back.
function setupBanner() {
  if (env.probablyDeltaChatPicker) {
    $("#show-setup").hidden = true;
    return;
  }
  const mine = env.isAndroid || env.isIOS ? "mobile" : "desktop";
  document.querySelector(`.platform[data-platform="${mine}"]`).classList.add("mine");
  let dismissed = false;
  try { dismissed = localStorage.getItem("setup-hidden") === "1"; } catch {}
  $("#setup").hidden = dismissed || env.standalone;
  $("#hide-setup").addEventListener("click", () => {
    $("#setup").hidden = true;
    try { localStorage.setItem("setup-hidden", "1"); } catch {}
  });
  $("#show-setup").addEventListener("click", () => {
    $("#setup").hidden = false;
    $("#setup").scrollIntoView({ behavior: "smooth" });
  });
}

// ---------- init ----------
const pickerUrl = new URL("./", location.href).href;
$("#picker-url").textContent = pickerUrl;
$("#search").addEventListener("input", renderApps);
setupBanner();
$("#copy-url").addEventListener("click", (e) => copy(pickerUrl, e.target));
$("#copy-report").addEventListener("click", (e) => copy($("#report").textContent, e.target));

// Skip the service worker inside Delta Chat's picker: there all requests are
// proxied by the app, and an offline cache adds nothing but confusion.
if ("serviceWorker" in navigator && !env.probablyDeltaChatPicker) {
  navigator.serviceWorker.register("sw.js").catch((e) => note(`service worker failed: ${e}`));
}

renderReport();
loadApps();
