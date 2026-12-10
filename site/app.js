// xdc test store: plain JS, no build step.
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

function renderContext() {
  let html;
  if (env.probablyDeltaChatPicker) {
    html = `<b>You seem to be inside Delta Chat's app picker.</b> Tap <b>Get</b> to attach an app to the chat.`;
  } else if (env.isAndroid) {
    html = `<b>Android browser.</b> <b>Get</b> downloads the .xdc. <b>Share</b> tries to hand it to Delta Chat via the share sheet` +
      (!shareApi["navigator.share"] ? ` but this browser has no Web Share API.` : bestShareMime ? "." : ` but this browser says it can't share .xdc files.`) +
      ` The app picker setup below is the most reliable path.`;
  } else if (env.isIOS) {
    html = `<b>iOS.</b> <b>Share</b> tries the share sheet; <b>Get</b> downloads to Files. Delta Chat may not show up as a target (see docs). The app picker setup below is the most reliable path.`;
  } else {
    html = `<b>Desktop.</b> <b>Get</b> downloads the .xdc; open it with Delta Chat Desktop or drag it into a chat.`;
  }
  $("#context").innerHTML = html;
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

function tagEl(text, detected) {
  const s = document.createElement("span");
  s.className = "tag" + (detected ? " detected" : "");
  s.textContent = text;
  if (detected) s.title = "detected from webxdc API usage in the source";
  return s;
}

function renderApps(apps) {
  const ul = $("#apps");
  ul.innerHTML = "";
  for (const app of apps) {
    const li = document.createElement("li");
    li.className = "app";

    const img = document.createElement("img");
    img.src = app.icon || "icons/icon-192.png";
    img.alt = "";
    li.append(img);

    const body = document.createElement("div");
    const h = document.createElement("h3");
    h.textContent = app.name;
    const p = document.createElement("p");
    p.textContent = app.description;
    const tags = document.createElement("div");
    tags.className = "tags";
    tags.append(tagEl(app.category, false));
    for (const t of app.tags) tags.append(tagEl(t, false));
    for (const t of app.detected_tags) tags.append(tagEl(t, true));

    const actions = document.createElement("div");
    actions.className = "actions";
    // Plain link, no `download` attribute: Delta Chat's picker intercepts navigations to *.xdc.
    const get = document.createElement("a");
    get.className = "get";
    get.href = app.xdc;
    get.textContent = "Get";
    get.addEventListener("click", () => note(`get ${app.id}: tapped link ${app.xdc}`));
    actions.append(get);

    if (shareApi["navigator.share"] && !env.probablyDeltaChatPicker) {
      const share = document.createElement("button");
      share.className = "secondary";
      share.textContent = "Share…";
      share.addEventListener("click", () => shareApp(app));
      actions.append(share);
      // Big apps aren't preloaded (Data Dealer HQ is ~14 MiB); for those, Share fetches on tap,
      // which Chrome usually tolerates and Safari may reject for lack of a fresh user gesture.
      if (app.size < PRELOAD_LIMIT) preload(app);
    }
    const size = document.createElement("span");
    size.className = "hint";
    const kb = app.size / 1024;
    size.textContent = [app.version, app.released, kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb.toFixed(0)} KB`]
      .filter(Boolean).join(" · ");
    actions.append(size);

    body.append(h, p, tags, actions);
    li.append(body);
    ul.append(li);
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

async function loadApps() {
  try {
    const res = await fetch("apps.json", { cache: "no-cache" });
    const data = await res.json();
    renderApps(data.apps);
    setupShareLab(data.apps);
  } catch (e) {
    $("#apps").innerHTML = "<li>Could not load apps.</li>";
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

// ---------- init ----------
const pickerUrl = new URL("./", location.href).href;
$("#picker-url").textContent = pickerUrl;
$("#copy-url").addEventListener("click", (e) => copy(pickerUrl, e.target));
$("#copy-report").addEventListener("click", (e) => copy($("#report").textContent, e.target));

// Skip the service worker inside Delta Chat's picker: there all requests are
// proxied by the app, and an offline cache adds nothing but confusion.
if ("serviceWorker" in navigator && !env.probablyDeltaChatPicker) {
  navigator.serviceWorker.register("sw.js").catch((e) => note(`service worker failed: ${e}`));
}

renderContext();
renderReport();
loadApps();
