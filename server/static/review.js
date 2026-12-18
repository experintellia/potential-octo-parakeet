// Review UI. Everything shown here comes from submitters (names, descriptions, code, AI text), so it is
// only ever put into the page as text, never as HTML.
"use strict";

const $ = (s, r = document) => r.querySelector(s);
const main = $("#main");
const MONACO = document.body.dataset.monaco;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json", "x-xdcstore": "1" }, body: JSON.stringify(body),
  });
  if (res.status === 401) { location.href = "/login?next=" + encodeURIComponent(location.pathname); throw new Error("signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(text) {
  const t = el("div", { class: "toast", role: "status" }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 4000);
}

function ask(title, text, { placeholder = "Note (optional)", required = false, ok = "OK" } = {}) {
  const d = $("#dlg");
  $("#dlg-title").textContent = title;
  $("#dlg-text").textContent = text;
  $("#dlg-note").value = "";
  $("#dlg-note").placeholder = placeholder;
  $("#dlg-ok").textContent = ok;
  d.showModal();
  return new Promise((resolve) => {
    d.onclose = () => {
      const note = $("#dlg-note").value.trim();
      if (d.returnValue !== "ok") return resolve(null);
      if (required && !note) { toast("Please write a note."); return resolve(null); }
      resolve(note);
    };
  });
}

// ---------- list ----------
async function showList() {
  main.replaceChildren(el("p", { class: "muted" }, "Loading submissions…"));
  const { submissions, forge } = await api("/api/submissions");
  main.replaceChildren(
    el("h1", {}, "Submissions"),
    el("p", { class: "muted" }, `Open pull requests that add or change apps in catalog/ (${forge}).`),
    submissions.length
      ? el("div", { class: "list" }, submissions.map((pr) => el("a", { class: "card", href: `#/pr/${pr.number}` },
          el("div", { class: "row" }, el("b", {}, `#${pr.number} ${pr.title}`), el("span", { class: "muted" }, `by ${pr.author}`)),
          el("div", { class: "muted mono" }, pr.catalog_files.join(", ")))))
      : el("p", { class: "card" }, "Nothing to review right now."),
  );
}

// ---------- one pull request ----------
const LEVEL_ORDER = { error: 0, warn: 1, info: 2 };

async function showPr(n) {
  main.replaceChildren(el("p", { class: "muted" }, "Loading the review bundle…"));
  const data = await api(`/api/submissions/${n}`);
  const { pr } = data;
  const head = el("div", { class: "pr-head" },
    el("div", {},
      el("h1", {}, `#${pr.number} ${pr.title}`),
      el("div", { class: "muted" }, `by ${pr.author} · `, el("a", { href: pr.url, target: "_blank", rel: "noopener" }, "open on the forge"),
        ` · commit `, el("code", {}, pr.head_sha.slice(0, 12)), ` · ${pr.state}`)));
  if (!data.bundle) {
    main.replaceChildren(head, el("p", { class: "card" }, "The automatic checks haven't finished for this commit yet. Reload in a few minutes."));
    return;
  }
  const allOk = data.apps.length && data.apps.every((a) => a.report.ok);
  const picks = new Map(); // app id -> ordered list of approved screenshot files
  const approve = el("button", { class: "btn primary", disabled: !allOk || pr.state !== "open", onclick: async () => {
    const shots = Object.fromEntries([...picks].map(([id, list]) => [id, [...list]]));
    const count = Object.values(shots).flat().length;
    const note = await ask("Approve and merge?", `This merges #${pr.number} into the store and adds ${count} screenshot(s). The store updates on its next build.`, { ok: "Approve and merge" });
    if (note === null) return;
    approve.disabled = true;
    try {
      const r = await api(`/api/submissions/${n}/approve`, { head_sha: pr.head_sha, screenshots: shots, note });
      toast(r.problems.length ? `Merged, but: ${r.problems.join("; ")}` : "Approved and merged.");
      showPr(n);
    } catch (e) { toast(e.message); approve.disabled = false; }
  } }, "Approve and merge");
  const changes = el("button", { class: "btn danger", disabled: pr.state !== "open", onclick: async () => {
    const note = await ask("Request changes", "This posts your note as a comment on the pull request.", { placeholder: "What should change?", required: true, ok: "Post" });
    if (!note) return;
    try { await api(`/api/submissions/${n}/request-changes`, { head_sha: pr.head_sha, note }); toast("Comment posted."); showPr(n); }
    catch (e) { toast(e.message); }
  } }, "Request changes");
  head.append(el("div", { class: "row" }, changes, approve));

  const sections = data.apps.map((app) => appSection(n, app, picks));
  const hist = data.decisions.length ? el("div", { class: "card" }, el("h3", {}, "History"),
    data.decisions.map((d) => el("div", {}, `${new Date(d.at * 1000).toLocaleString()}: ${d.by} ${d.decision === "approve" ? "approved" : "requested changes"} ${d.app_id} at ${d.head_sha.slice(0, 12)}${d.note ? `: ${d.note}` : ""}`))) : null;
  const notes = [];
  if (!allOk) notes.push(el("p", { class: "card warn" }, "The automatic checks found problems, so this can't be approved yet. The developer can fix them by pushing to the pull request."));
  if (data.bundle.other_changes?.length) notes.push(el("p", { class: "card warn" }, `This pull request also changes files outside catalog/: ${data.bundle.other_changes.join(", ")}.`));
  main.replaceChildren(head, ...notes, ...sections, hist || "");
}

function appSection(n, app, picks) {
  const r = app.report, sub = r.submission || {};
  const ch = app.changes && app.changes.from ? app.changes : null;
  const tabs = [...(ch ? [["changes", "Changes"]] : []), ["checks", "Checks"], ["ai", "AI report"], ["test", "Test"], ["shots", "Screenshots"], ["code", "Code"]];
  const body = el("div");
  const bar = el("div", { class: "tabs", role: "tablist" });
  const views = {};
  const open = (key) => {
    for (const b of bar.children) b.setAttribute("aria-selected", String(b.dataset.key === key));
    if (!views[key]) views[key] = render[key]();
    body.replaceChildren(views[key]);
  };
  for (const [key, label] of tabs) bar.append(el("button", { role: "tab", "data-key": key, onclick: () => open(key) }, label));
  const render = {
    checks: () => checksView(r),
    ai: () => aiView(app.ai, sub),
    test: () => emulatorView(app),
    shots: () => shotsView(n, app, picks),
    code: () => codeView(n, app),
    changes: () => changesView(n, app, ch),
  };
  // build the screenshot picks right away so Approve sends the defaults even if the tab is never opened
  defaultPicks(app, picks);
  const s = el("section", { class: "card", style: "margin-bottom:16px" },
    el("div", { class: "row" },
      el("h2", { style: "margin:0" }, sub.name || r.manifest?.name || app.id),
      el("span", { class: `badge ${r.ok ? "ok" : "error"}` }, r.ok ? "checks passed" : "checks failed"),
      ch ? el("span", { class: "badge update" }, `update ${ch.from.version || ch.from.sha256.slice(0, 8)} → ${ch.to.version || ch.to.sha256.slice(0, 8)}`) : null,
      app.ai?.risk ? el("span", { class: `badge ${app.ai.risk}` }, `AI risk: ${app.ai.risk}`) : null,
      el("span", { class: "muted mono" }, `catalog/${app.id}.json`)),
    bar, body);
  open(ch ? "changes" : "checks");
  return s;
}

function checksView(r) {
  const sub = r.submission || {};
  const findings = [...(r.findings || [])].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  const apis = Object.entries(r.apis || {}).filter(([, f]) => f.length).map(([k, f]) => `${k} (${f.slice(0, 3).join(", ")}${f.length > 3 ? ", …" : ""})`);
  return el("div", { class: "grid2" },
    el("div", {},
      el("h3", {}, "Findings"),
      findings.length ? el("ul", { class: "findings" }, findings.map((f) => el("li", {},
        el("span", {}, el("span", { class: `badge ${f.level}` }, f.level)),
        el("div", {}, f.text, f.where ? el("div", { class: "where mono" }, f.where.join(", ")) : null)))) : el("p", { class: "muted" }, "Nothing found."),
      el("h3", { style: "margin-top:16px" }, "webxdc APIs used"),
      el("p", { class: "mono" }, apis.length ? apis.join("; ") : "none"),
      el("p", {}, "Claimed: ", el("b", {}, (r.claimed || []).join(", ") || "nothing"), " · Detected: ", el("b", {}, (r.detected || []).join(", ") || "nothing"))),
    el("div", {},
      el("h3", {}, "Submission"),
      el("table", { class: "kv" }, Object.entries({
        Source: sub.repo ? `github.com/${sub.repo}${sub.asset ? ` (${sub.asset})` : ""}` : sub.xdc_url,
        "Source code": sub.source_code_url || r.manifest?.source_code_url,
        Version: r.version, Size: r.size ? `${(r.size / 1024).toFixed(0)} KB` : null,
        Subtitle: sub.subtitle, Description: sub.description, Category: sub.category,
        Tags: (sub.tags || []).join(", "), Behaviour: (sub.behaviour || []).join(", "), License: sub.license,
        Donate: sub.donate, "Note to reviewers": sub.contact_note,
      }).filter(([, v]) => v).map(([k, v]) => el("tr", {}, el("td", {}, k), el("td", {}, String(v)))))));
}

function aiView(ai, sub) {
  if (!ai || ai.skipped) return el("p", { class: "muted" }, ai?.skipped || "No AI report.");
  const s = ai.suggested || {};
  const diff = (a, b) => JSON.stringify([...(a || [])].sort()) !== JSON.stringify([...(b || [])].sort());
  return el("div", {},
    el("p", {}, el("span", { class: `badge ${ai.risk}` }, `risk: ${ai.risk}`), " ", ai.summary || ""),
    ai.matches_description === false ? el("p", { class: "warn" }, "The AI thinks the app doesn't match its description.") : null,
    el("h3", {}, "Findings"),
    (ai.findings || []).length ? el("ul", { class: "findings" }, ai.findings.map((f) => el("li", {},
      el("span", {}, el("span", { class: `badge ${f.severity}` }, f.severity)),
      el("div", {}, el("b", {}, f.what || ""), f.why ? el("div", {}, f.why) : null, f.file ? el("div", { class: "where mono" }, `${f.file}${f.line ? `:${f.line}` : ""}`) : null)))) : el("p", { class: "muted" }, "None."),
    el("h3", { style: "margin-top:16px" }, "Suggestions"),
    el("table", { class: "kv" },
      el("tr", {}, el("td", {}, "Category"), el("td", {}, `${s.category || "-"}${s.category && s.category !== sub.category ? ` (submitted: ${sub.category})` : ""}`)),
      el("tr", {}, el("td", {}, "Behaviour"), el("td", {}, `${(s.behaviour || []).join(", ") || "-"}${diff(s.behaviour, sub.behaviour) ? ` (submitted: ${(sub.behaviour || []).join(", ") || "none"})` : ""}`)),
      el("tr", {}, el("td", {}, "Tags"), el("td", {}, (s.tags || []).join(", ") || "-"))),
    ai.notes ? el("p", {}, ai.notes) : null,
    el("p", { class: "muted" }, `${ai.provider} / ${ai.model}${ai.not_included?.length ? ` · not read (too big): ${ai.not_included.join(", ")}` : ""}`));
}

// ---------- emulator: several chat members side by side ----------
function emulatorView(app) {
  const wrap = el("div", { class: "emu" });
  const log = el("div", { class: "log", "aria-label": "Event log" });
  let chat;
  const start = (members) => { chat?.stop(); chat = new Chat(app.sandbox, members, wrap, log); };
  const count = el("select", { onchange: () => start(Number(count.value)) },
    [2, 3, 4].map((k) => el("option", { value: k }, `${k} members`)));
  const view = el("div", {},
    el("p", { class: "muted" }, "Each frame is one chat member running the app in a sandbox. Updates and realtime data go between them like in a chat. Storage is in memory and resets on Reset."),
    el("div", { class: "row", style: "margin-bottom:10px" }, count,
      el("button", { class: "btn", onclick: () => start(Number(count.value)) }, "Reset"),
      el("button", { class: "btn", onclick: (e) => {
        chat.offline = !chat.offline;
        if (!chat.offline) chat.flush();
        e.target.textContent = chat.offline ? "Go online (deliver queued updates)" : "Go offline";
        chat.write(chat.offline ? "offline: updates are held back" : "online again");
      } }, "Go offline")),
    wrap, log);
  start(2);
  return view;
}

class Chat {
  constructor(base, members, wrap, log) {
    this.updates = []; this.serial = 0; this.log = log; this.offline = false; this.queue = [];
    this.frames = []; this.listening = new Set(); this.realtime = new Set();
    this.onmsg = (e) => this.handle(e);
    window.addEventListener("message", this.onmsg);
    log.replaceChildren();
    wrap.replaceChildren(...Array.from({ length: members }, (_, i) => {
      const f = el("iframe", { sandbox: "allow-scripts allow-forms allow-modals allow-pointer-lock", src: `${base}/${i}/index.html`, title: `Member ${i + 1}` });
      this.frames.push(f);
      return el("div", { class: "peer" }, el("h4", {}, ["Alice", "Bob", "Carol", "Dave"][i]), f);
    }));
  }
  stop() { window.removeEventListener("message", this.onmsg); }
  write(text) { this.log.prepend(el("div", {}, `${new Date().toLocaleTimeString()} ${text}`)); }
  send(i, msg) { this.frames[i].contentWindow?.postMessage({ __xdcemu: 1, ...msg }, "*"); }
  flush() { for (const q of this.queue.splice(0)) this.deliver(q); }
  deliver(u) { for (const i of this.listening) this.send(i, { type: "update", update: u }); }
  handle(e) {
    const i = this.frames.findIndex((f) => f.contentWindow === e.source);
    if (i < 0 || !e.data?.__xdcemu) return;
    const d = e.data, who = ["Alice", "Bob", "Carol", "Dave"][i];
    if (d.type === "listen") {
      this.listening.add(i);
      for (const u of this.updates) if (u.serial > d.serial) this.send(i, { type: "update", update: u });
      this.send(i, { type: "replayed" });
    } else if (d.type === "send-update") {
      const u = { ...d.update, serial: ++this.serial, max_serial: this.serial };
      this.updates.push(u);
      for (const x of this.updates) x.max_serial = this.serial;
      const size = JSON.stringify(d.update).length;
      this.write(`${who} sendUpdate #${u.serial} (${size} bytes)${d.description ? ` "${d.description}"` : ""}${u.summary ? ` summary: ${u.summary}` : ""}${u.info ? ` info: ${u.info}` : ""}${u.notify ? " (notify)" : ""}`);
      if (size > 128000) this.write(`  ⚠ larger than sendUpdateMaxSize`);
      if (this.offline) this.queue.push(u); else this.deliver(u);
    } else if (d.type === "rt-join") { this.realtime.add(i); this.write(`${who} joined the realtime channel`); }
    else if (d.type === "rt-leave") { this.realtime.delete(i); this.write(`${who} left the realtime channel`); }
    else if (d.type === "rt-send") {
      if (this.offline) return this.write(`${who} realtime data dropped (offline)`);
      for (const j of this.realtime) if (j !== i) this.send(j, { type: "rt-data", data: d.data });
      this.write(`${who} realtime ${d.data.length} bytes`);
    } else if (d.type === "send-to-chat") this.write(`${who} sendToChat: ${d.text || ""}${d.file ? ` [file ${d.file.name}]` : ""}`);
    else if (d.type === "import-files") this.write(`${who} importFiles ${JSON.stringify(d.filter)} (returns nothing here)`);
    else if (d.type === "error") this.write(`${who} error: ${d.text}`);
  }
}

// ---------- screenshots ----------
function defaultPicks(app, picks) {
  if (picks.has(app.id)) return;
  // an update keeps the store's current screenshots unless the reviewer picks new ones
  if (app.changes?.from) { picks.set(app.id, []); return; }
  const shots = app.screenshots?.shots || [];
  const preferred = shots.filter((s) => s.by !== "auto");
  picks.set(app.id, (preferred.length ? preferred : shots).map((s) => s.file));
}

function shotsView(n, app, picks) {
  const shots = app.screenshots?.shots || [];
  const grid = el("div", { class: "shots" });
  const draw = () => {
    const order = picks.get(app.id);
    const sorted = [...shots].sort((a, b) => (order.indexOf(a.file) + 1 || 99) - (order.indexOf(b.file) + 1 || 99));
    grid.replaceChildren(...sorted.map((s) => {
      const pos = order.indexOf(s.file);
      return el("figure", { class: `shot ${pos >= 0 ? "on" : ""}`, style: "margin:0" },
        el("img", { src: `/api/submissions/${n}/${app.id}/shot/${encodeURIComponent(s.file)}`, alt: s.caption || s.file, loading: "lazy" }),
        el("div", { class: "row" },
          el("label", { class: "row", style: "font-weight:600" }, el("input", { type: "checkbox", style: "width:auto", checked: pos >= 0, onchange: (e) => {
            const list = picks.get(app.id);
            if (e.target.checked) list.push(s.file); else list.splice(list.indexOf(s.file), 1);
            draw();
          } }), pos >= 0 ? `#${pos + 1}` : "use"),
          pos > 0 ? el("button", { class: "link", title: "Move earlier", onclick: () => { const l = picks.get(app.id); l.splice(pos, 1); l.splice(pos - 1, 0, s.file); draw(); } }, "← earlier") : null),
        el("figcaption", { class: "muted", style: "font-size:12px" }, `${{ ai: "AI, in use", auto: "automatic, first screen", author: "from the developer" }[s.by] || s.by}${s.caption ? `: ${s.caption}` : ""}`));
    }));
  };
  draw();
  return el("div", {},
    el("p", { class: "muted" }, app.changes?.from
      ? "This is an update: the store keeps its current screenshots unless you pick new ones here."
      : "Pick the screenshots the store shows, in order. They are committed to the store with the merge."),
    (app.screenshots?.notes || []).map((t) => el("p", { class: "muted" }, t)),
    shots.length ? grid : el("p", {}, "No screenshot candidates."));
}

// ---------- code viewer (Monaco, read only) ----------
let monacoReady = null;
function loadMonaco() {
  if (monacoReady) return monacoReady;
  monacoReady = new Promise((resolve, reject) => {
    // Workers come from another origin when Monaco is on a CDN; a tiny same-origin blob starts them.
    window.MonacoEnvironment = { getWorkerUrl: () => URL.createObjectURL(new Blob(
      [`self.MonacoEnvironment={baseUrl:${JSON.stringify(new URL(MONACO + "/..", location.href).href + "/")}};importScripts(${JSON.stringify(new URL(MONACO + "/base/worker/workerMain.js", location.href).href)});`],
      { type: "text/javascript" })) };
    const s = el("script", { src: `${MONACO}/loader.js` });
    s.onload = () => { window.require.config({ paths: { vs: MONACO } }); window.require(["vs/editor/editor.main"], () => resolve(window.monaco), reject); };
    s.onerror = () => reject(new Error("Monaco could not be loaded"));
    document.head.append(s);
  });
  return monacoReady;
}

const LANG = { js: "javascript", mjs: "javascript", html: "html", htm: "html", css: "css", json: "json", md: "markdown", svg: "xml", toml: "ini", txt: "plaintext" };

function codeView(n, app) {
  const files = app.report.files || [];
  const list = el("div", { class: "files", role: "listbox", "aria-label": "Files" });
  const pane = el("div", { class: "editor" });
  let editor = null;
  const show = async (f, btn) => {
    for (const b of list.children) b.setAttribute("aria-selected", String(b === btn));
    const res = await fetch(`/api/submissions/${n}/${app.id}/file/${f.name.split("/").map(encodeURIComponent).join("/")}`);
    const text = await res.text();
    const lang = LANG[f.name.split(".").pop().toLowerCase()] || "plaintext";
    try {
      const monaco = await loadMonaco();
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      if (!editor) { pane.replaceChildren(); editor = monaco.editor.create(pane, { readOnly: true, domReadOnly: true, automaticLayout: true, minimap: { enabled: true }, theme: dark ? "vs-dark" : "vs", wordWrap: "on", scrollBeyondLastLine: false }); }
      const old = editor.getModel();
      editor.setModel(monaco.editor.createModel(text, lang));
      old?.dispose();
    } catch {
      pane.replaceChildren(el("pre", {}, text)); // no Monaco (offline, blocked CDN): plain text
    }
  };
  for (const f of files) {
    const b = el("button", { role: "option", onclick: () => show(f, b) }, el("span", {}, f.name), el("small", {}, f.size > 1024 ? `${(f.size / 1024).toFixed(0)} KB` : `${f.size} B`));
    list.append(b);
  }
  const first = files.find((f) => f.name === "index.html") || files[0];
  if (first) setTimeout(() => show(first, [...list.children][files.indexOf(first)]), 0);
  return el("div", { class: "code" }, list, pane);
}

// ---------- update review: what changed since the approved version ----------
function changesView(n, app, ch) {
  const enc = (name) => name.split("/").map(encodeURIComponent).join("/");
  const size = (b) => (b >= 10240 ? `${(b / 1024).toFixed(0)} KB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`);
  const rows = [
    ...ch.changed.map((f) => ({ ...f, kind: "changed" })),
    ...ch.added.map((f) => ({ ...f, kind: "added" })),
    ...ch.removed.map((f) => ({ ...f, kind: "removed" })),
  ];
  // every file of the new version plus the removed ones, as a folder tree; unchanged files are listed
  // too (muted), folders without changes start collapsed
  const kindOf = new Map(rows.map((f) => [f.name, f]));
  const all = [...rows, ...(app.report.files || []).filter((f) => !kindOf.has(f.name)).map((f) => ({ ...f, kind: "same" }))];
  const root = { dirs: new Map(), files: [] };
  for (const f of all) {
    const parts = f.name.split("/");
    let node = root;
    for (const d of parts.slice(0, -1)) {
      if (!node.dirs.has(d)) node.dirs.set(d, { dirs: new Map(), files: [] });
      node = node.dirs.get(d);
    }
    node.files.push({ ...f, base: parts.at(-1) });
  }
  const changes = (node) => node.files.filter((f) => f.kind !== "same").length + [...node.dirs.values()].reduce((n, d) => n + changes(d), 0);
  const list = el("div", { class: "files tree", role: "tree", "aria-label": "Files" });
  const pane = el("div", { class: "editor" });
  let editor = null;
  const show = async (f, btn) => {
    for (const b of list.querySelectorAll(".change")) b.setAttribute("aria-selected", String(b === btn));
    if (f.binary) { editor?.dispose(); editor = null; pane.replaceChildren(el("p", { class: "muted", style: "padding:16px" }, `Binary file, ${f.kind}.`)); return; }
    const get = async (where) => (await fetch(`/api/submissions/${n}/${app.id}/${where}/${enc(f.name)}`)).text();
    const [before, after] = await Promise.all([f.kind === "added" ? "" : get("previous"), f.kind === "removed" ? "" : get("file")]);
    // (for an unchanged file both sides are the same, so the diff view just shows it)
    const lang = LANG[f.name.split(".").pop().toLowerCase()] || "plaintext";
    try {
      const monaco = await loadMonaco();
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      if (!editor) { pane.replaceChildren(); editor = monaco.editor.createDiffEditor(pane, { readOnly: true, originalEditable: false, automaticLayout: true, theme: dark ? "vs-dark" : "vs", renderSideBySide: pane.clientWidth > 700, scrollBeyondLastLine: false }); }
      const old = editor.getModel();
      editor.setModel({ original: monaco.editor.createModel(before, lang), modified: monaco.editor.createModel(after, lang) });
      old?.original.dispose(); old?.modified.dispose();
      // open where the first change is (Monaco's folding of unchanged lines draws its bars over the code
      // in this version, so the whole file stays and the change is scrolled into view instead)
      const reveal = editor.onDidUpdateDiff(() => {
        reveal.dispose();
        const first = editor.getLineChanges()?.[0];
        if (first) editor.getModifiedEditor().revealLineInCenter(first.modifiedStartLineNumber);
      });
    } catch {
      editor = null;
      pane.replaceChildren(el("pre", {}, after || before));
    }
  };
  const fileButton = (f, depth) => {
    const b = el("button", { role: "treeitem", class: `change ${f.kind}`, style: `padding-left:${8 + depth * 14}px`, onclick: () => show(f, b) },
      el("span", {}, el("b", { class: `mark ${f.kind}` }, { changed: "M", added: "A", removed: "D", same: "" }[f.kind]), " ", f.base),
      el("small", {}, f.kind === "changed" ? `${size(f.before_size)} → ${size(f.size)}` : size(f.size), f.minified ? " · minified" : ""));
    return b;
  };
  const byName = (a, b) => a.localeCompare(b);
  const draw = (node, depth) => [
    ...[...node.dirs.entries()].sort(([a], [b]) => byName(a, b)).map(([name, d]) => {
      const n = changes(d);
      return el("details", { class: "dir", open: n > 0 },
        el("summary", { style: `padding-left:${8 + depth * 14}px` }, el("span", {}, `${name}/`), n ? el("small", { class: "count" }, `${n} change${n > 1 ? "s" : ""}`) : el("small", {}, "unchanged")),
        ...draw(d, depth + 1));
    }),
    ...node.files.sort((a, b) => (a.kind === "same") - (b.kind === "same") || byName(a.base, b.base)).map((f) => fileButton(f, depth)),
  ];
  list.append(...draw(root, 0));
  const firstChange = list.querySelector(".change.changed") || list.querySelector(".change:not(.same)");
  if (firstChange) setTimeout(() => firstChange.click(), 0);
  const same = ch.from.sha256 === ch.to.sha256;
  const summary = el("p", {}, same
    ? "The .xdc is identical to the approved version; only the store listing changed."
    : `${ch.changed.length} changed, ${ch.added.length} added, ${ch.removed.length} removed, ${ch.unchanged} unchanged file(s) since the approved version${ch.from.version ? ` ${ch.from.version}` : ""}.`);
  const hint = rows.some((f) => f.minified) ? el("p", { class: "muted" }, "Minified files are hard to read in a diff, but which files changed, and how much, still tells you a lot.") : null;
  return el("div", {}, summary, hint || "", rows.length ? el("div", { class: "code" }, list, pane) : "");
}

// ---------- routing ----------
async function route() {
  const m = location.hash.match(/^#\/pr\/(\d+)/);
  try { await (m ? showPr(Number(m[1])) : showList()); }
  catch (e) { main.replaceChildren(el("p", { class: "card warn" }, `Could not load: ${e.message}`)); }
}
addEventListener("hashchange", route);
api("/api/me").then((me) => { $("#me").textContent = `${me.name} · ${me.role}`; route(); }).catch(() => {});
