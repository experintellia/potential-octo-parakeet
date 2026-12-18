// Review UI. Everything shown here comes from submitters (names, descriptions, code, AI text), so it is
// only ever put into the page as text, never as HTML.
import { CATEGORIES, TOPICS, BEHAVIOURS, BEHAVIOUR_GROUPS, BEHAVIOUR_ICONS, LIMITS, validate } from "/static/schema.js";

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
  if (res.status === 401) { location.href = "/login"; throw new Error("signed out"); }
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
  const pages = new Map(); // app id -> the store page editor's state
  const approve = el("button", { class: "btn primary", disabled: !allOk || pr.state !== "open", onclick: async () => {
    const shots = Object.fromEntries([...picks].map(([id, list]) => [id, [...list]]));
    const count = Object.values(shots).flat().length;
    const listing = {}, edited = [], open = [];
    for (const [id, page] of pages) {
      const changes = pageChanges(page);
      if (changes) { listing[id] = changes; edited.push(id); }
      const errs = pageErrors(page);
      if (errs.length) return toast(`Fix the store page of ${id} first: ${errs[0]}`);
      open.push(...pageTodo(page, picks).filter((t) => !t.done).map((t) => `${id}: ${t.text}`));
    }
    const text = `This merges #${pr.number} into the store and adds ${count} screenshot(s)${edited.length ? `, with your edits to the store page of ${edited.join(", ")}` : ""}. The store updates on its next build.`
      + (open.length ? `\n\nNot done yet on the store page: ${open.join("; ")}.` : "");
    const note = await ask(open.length ? "Approve with an unfinished store page?" : "Approve and merge?", text, { ok: open.length ? "Approve anyway" : "Approve and merge" });
    if (note === null) return;
    approve.disabled = true;
    try {
      const r = await api(`/api/submissions/${n}/approve`, { head_sha: pr.head_sha, screenshots: shots, listing, note });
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

  const sections = data.apps.map((app) => appSection(n, app, picks, pages));
  const hist = data.decisions.length ? el("div", { class: "card" }, el("h3", {}, "History"),
    data.decisions.map((d) => el("div", {}, `${new Date(d.at * 1000).toLocaleString()}: ${d.by} ${d.decision === "approve" ? "approved" : "requested changes"} ${d.app_id} at ${d.head_sha.slice(0, 12)}${d.note ? `: ${d.note}` : ""}`))) : null;
  const notes = [];
  if (!allOk) notes.push(el("p", { class: "card warn" }, "The automatic checks found problems, so this can't be approved yet. The developer can fix them by pushing to the pull request."));
  if (data.bundle.other_changes?.length) notes.push(el("p", { class: "card warn" }, `This pull request also changes files outside catalog/: ${data.bundle.other_changes.join(", ")}.`));
  main.replaceChildren(head, ...notes, ...sections, hist || "");
}

/** An xdcget import whose provenance the checks confirmed (an error on the "imported" marker means it came from any other pull request). */
const isImport = (report) => (report.submission || {}).imported === "xdcget" && !(report.findings || []).some((f) => f.code === "imported" && f.level === "error");

function appSection(n, app, picks, pages) {
  const r = app.report, sub = r.submission || {};
  const ch = app.changes && app.changes.from ? app.changes : null;
  const imported = isImport(r);
  const tabs = [...(ch ? [["changes", "Changes"]] : []), ...(imported ? [["store", "Store page"]] : []), ["checks", "Checks"], ["ai", "AI report"],
    ["test", "Test"], ["shots", "Screenshots"], ...(imported ? [] : [["store", "Store page"]]), ["code", "Code"]];
  const body = el("div");
  const bar = el("div", { class: "tabs", role: "tablist" });
  const views = {};
  const open = (key) => {
    for (const b of bar.children) b.setAttribute("aria-selected", String(b.dataset.key === key));
    if (key === "test") page.tested = true;
    // the store page shows the current screenshot picks and checklist, so it is drawn fresh each time
    if (!views[key] || key === "store") views[key] = render[key]();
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
    store: () => storeView(n, app, page, picks),
  };
  // build the screenshot picks right away so Approve sends the defaults even if the tab is never opened
  defaultPicks(app, picks);
  if (!pages.has(app.id)) pages.set(app.id, newPage(app));
  const page = pages.get(app.id);
  const s = el("section", { class: "card", style: "margin-bottom:16px" },
    el("div", { class: "row" },
      el("h2", { style: "margin:0" }, sub.name || r.manifest?.name || app.id),
      el("span", { class: `badge ${r.ok ? "ok" : "error"}` }, r.ok ? "checks passed" : "checks failed"),
      ch ? el("span", { class: "badge update" }, `update ${ch.from.version || ch.from.sha256.slice(0, 8)} → ${ch.to.version || ch.to.sha256.slice(0, 8)}`) : null,
      app.ai?.risk ? el("span", { class: `badge ${app.ai.risk}` }, `AI risk: ${app.ai.risk}`) : null,
      imported ? el("span", { class: "badge import" }, "imported from xdcget") : null,
      el("span", { class: "muted mono" }, `catalog/${app.id}.json`)),
    bar, body);
  open(ch ? "changes" : imported ? "store" : "checks");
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

// ---------- store page: the reviewer rewrites the listing before approving ----------
// Submitters write their own store page; apps from the xdcget import come with a one-line description,
// so the reviewer writes it here (with the AI's draft at hand). Edits go with Approve and land in the
// merged catalog file. Only these fields can be edited; the server checks them again.
const LISTING = ["name", "subtitle", "description", "category", "tags", "behaviour"];

function newPage(app) {
  const sub = app.report.submission || {};
  const values = Object.fromEntries(LISTING.map((k) => [k, Array.isArray(sub[k]) ? [...sub[k]] : sub[k] ?? (k === "tags" || k === "behaviour" ? [] : "")]));
  return { app, sub, values, ok: new Set(), tested: false, imported: isImport(app.report) };
}

const same = (a, b) => JSON.stringify(Array.isArray(a) ? [...a].sort() : a ?? "") === JSON.stringify(Array.isArray(b) ? [...b].sort() : b ?? "");

/** The edited fields, or null when the page is as submitted. */
function pageChanges(page) {
  const out = {};
  for (const k of LISTING) {
    const v = page.values[k], before = page.sub[k] ?? (k === "tags" || k === "behaviour" ? [] : "");
    if (!same(v, before)) out[k] = typeof v === "string" ? v.trim() : v;
  }
  return Object.keys(out).length ? out : null;
}

function pageErrors(page) {
  const sub = { ...page.sub };
  for (const k of LISTING) {
    const v = page.values[k];
    if (v === "" || (Array.isArray(v) && !v.length)) delete sub[k]; else sub[k] = typeof v === "string" ? v.trim() : v;
  }
  return validate(sub, page.app.id).filter((e) => LISTING.some((k) => e.includes(`"${k}"`)));
}

/** What an imported app's page still needs. A field counts as done once edited or marked as fine. */
function pageTodo(page, picks) {
  if (!page.imported) return [];
  const done = (k) => page.ok.has(k) || !same(page.values[k], page.sub[k] ?? (k === "behaviour" ? [] : ""));
  return [
    { key: "subtitle", text: "subtitle written", done: done("subtitle") },
    { key: "description", text: "description written", done: done("description") && page.values.description.trim().length >= 80 },
    { key: "category", text: "category checked", done: done("category") },
    { key: "behaviour", text: "chat behaviours picked", done: page.values.behaviour.length > 0 && done("behaviour") },
    { key: "shots", text: "screenshots picked", done: (picks.get(page.app.id) || []).length > 0 },
    { key: "test", text: "tried in the Test tab", done: page.tested },
  ];
}

function storeView(n, app, page, picks) {
  const v = page.values, ai = app.ai && !app.ai.skipped ? app.ai.suggested || {} : {};
  const r = app.report;
  const root = el("div", { class: "store-edit" });
  const errBox = el("div", { class: "errs", role: "alert" });
  const todoBox = el("ul", { class: "todo" });
  const preview = el("div", { class: "preview", "aria-label": "Store page preview" });
  const refresh = () => {
    const errs = pageErrors(page);
    errBox.replaceChildren(...errs.map((e) => el("p", { class: "warn" }, e)));
    todoBox.replaceChildren(...pageTodo(page, picks).map((t) => el("li", { class: t.done ? "done" : "" }, el("span", { class: "tick", "aria-hidden": "true" }, t.done ? "✓" : "○"), t.text)));
    preview.replaceChildren(...storePreview(n, app, page, picks));
    for (const [k, b] of okButtons) b.setAttribute("aria-pressed", String(page.ok.has(k)));
  };
  const set = (k, value) => { v[k] = value; refresh(); };
  const okButtons = new Map();
  const okButton = (k) => {
    if (!page.imported) return null;
    const b = el("button", { class: "chip ok-toggle", type: "button", title: "Mark as reviewed without changing it",
      onclick: () => { page.ok.has(k) ? page.ok.delete(k) : page.ok.add(k); refresh(); } }, "Looks good");
    okButtons.set(k, b);
    return b;
  };
  const counter = (k, max) => {
    const c = el("small", { class: "muted count" });
    const upd = () => { c.textContent = `${v[k].length} / ${max}`; c.classList.toggle("over", v[k].length > max); };
    upd();
    return [c, upd];
  };
  const suggestion = (k, label, show, apply) => {
    const has = Array.isArray(ai[k]) ? ai[k].length : ai[k];
    if (!has || same(ai[k], v[k])) return null;
    return el("div", { class: "suggest" }, el("span", { class: "muted" }, `AI ${label}: `), el("span", { class: k === "description" ? "pre" : "" }, show(ai[k])),
      el("button", { class: "link", type: "button", onclick: () => { apply(ai[k]); views(); } }, "Use this"));
  };
  // redraw the form after "Use this" so inputs and suggestions show the new value
  const views = () => root.replaceWith(storeView(n, app, page, picks));

  const field = (k, label, input, extra = []) => el("div", { class: "field" },
    el("div", { class: "row between" }, el("label", { for: `f-${app.id}-${k}` }, label), el("div", { class: "row" }, ...extra, okButton(k))), input);

  const name = el("input", { id: `f-${app.id}-name`, value: v.name, maxlength: String(LIMITS.name + 20), oninput: (e) => set("name", e.target.value) });
  const [subCount, subUpd] = counter("subtitle", LIMITS.subtitle);
  const subtitle = el("input", { id: `f-${app.id}-subtitle`, value: v.subtitle, oninput: (e) => { set("subtitle", e.target.value); subUpd(); } });
  const [descCount, descUpd] = counter("description", LIMITS.description);
  const desc = el("textarea", { id: `f-${app.id}-description`, rows: "9", oninput: (e) => { set("description", e.target.value); descUpd(); } });
  desc.value = v.description;
  const cat = el("select", { id: `f-${app.id}-category`, onchange: (e) => { set("category", e.target.value); views(); } },
    !CATEGORIES[v.category] ? el("option", { value: "", selected: true }, "Pick one") : null,
    Object.entries(CATEGORIES).map(([id, label]) => el("option", { value: id, selected: id === v.category }, label)));

  const toggle = (k, id, max) => (e) => {
    const list = v[k];
    if (e.target.checked) { if (list.length >= max) { e.target.checked = false; return toast(`At most ${max}.`); } list.push(id); }
    else list.splice(list.indexOf(id), 1);
    refresh();
  };
  const groups = BEHAVIOUR_GROUPS[v.category === "game" ? "game" : "app"];
  const shown = new Set(groups.flatMap(([, ids]) => ids));
  const extraB = v.behaviour.filter((b) => !shown.has(b)); // picked earlier under the other kind
  const behaviour = el("div", { class: "behaviours" },
    [...groups, ...(extraB.length ? [["Also picked", extraB]] : [])].map(([title, ids]) => el("fieldset", {}, el("legend", {}, title),
      ids.map((id) => el("label", { class: "check", title: BEHAVIOURS[id][1] },
        el("input", { type: "checkbox", checked: v.behaviour.includes(id), onchange: toggle("behaviour", id, 6) }),
        el("span", {}, el("b", {}, BEHAVIOURS[id][0]), el("small", { class: "muted" }, BEHAVIOURS[id][1])))))));
  const tagIds = [...TOPICS, ...Object.keys(CATEGORIES)].filter((t) => t !== v.category);
  const tags = el("div", { class: "tags" }, tagIds.map((t) => el("label", { class: "check chip" },
    el("input", { type: "checkbox", checked: v.tags.includes(t), onchange: toggle("tags", t, LIMITS.tags) }), CATEGORIES[t] || t)));

  const detected = (r.detected || []).length ? el("p", { class: "muted" }, "Detected in the code: ", (r.detected || []).map((b) => BEHAVIOURS[b]?.[0] || b).join(", ")) : null;
  const intro = page.imported
    ? el("div", { class: "card import-note" },
        el("b", {}, "Imported from the webxdc.org collection."),
        el("p", { class: "muted" }, "The developer didn't write this page: it is xdcget's one-line description plus our earlier picks. Make it a page worth showing before approving."),
        todoBox)
    : el("p", { class: "muted" }, "The store page as the developer wrote it. Edits here go with the approval, in the merged file.");

  root.append(intro,
    el("div", { class: "store-grid" },
      el("div", { class: "stack" },
        field("name", "Name", name),
        field("subtitle", "Subtitle", subtitle, [subCount]),
        suggestion("subtitle", "subtitle", (x) => x, (x) => { v.subtitle = x.slice(0, LIMITS.subtitle); }),
        field("description", "Description", desc, [descCount]),
        suggestion("description", "description", (x) => x, (x) => { v.description = x.slice(0, LIMITS.description); }),
        field("category", "Category", cat),
        suggestion("category", "category", (x) => CATEGORIES[x] || x, (x) => { if (CATEGORIES[x]) v.category = x; }),
        field("behaviour", "In the chat", behaviour),
        detected,
        suggestion("behaviour", "behaviours", (x) => x.map((b) => BEHAVIOURS[b]?.[0] || b).join(", "), (x) => { v.behaviour = x.filter((b) => b in BEHAVIOURS).slice(0, 6); }),
        field("tags", "Tags", tags),
        errBox),
      el("div", {}, el("h3", {}, "Preview"), preview)));
  refresh();
  return root;
}

function behaviourChip(id) {
  const [d, color] = BEHAVIOUR_ICONS[id] || [];
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", d || "");
  p.setAttribute("fill", color || "currentColor");
  svg.append(p);
  return el("span", { class: "bchip" }, svg, BEHAVIOURS[id]?.[0] || id);
}

function storePreview(n, app, page, picks) {
  const v = page.values, sub = page.sub;
  const icon = app.report.icon
    ? el("img", { class: "app-icon", src: `/api/submissions/${n}/${app.id}/icon`, alt: "" })
    : el("div", { class: "app-icon blank" }, (v.name || app.id).slice(0, 1).toUpperCase());
  const shots = (picks.get(app.id) || []).map((f) => el("img", { src: `/api/submissions/${n}/${app.id}/shot/${encodeURIComponent(f)}`, alt: "", loading: "lazy" }));
  return [
    el("div", { class: "phone" },
      el("div", { class: "row app-head" }, icon,
        el("div", {}, el("div", { class: "app-name" }, v.name || app.report.manifest?.name || app.id),
          el("div", { class: "muted" }, v.subtitle || "No subtitle"),
          el("div", { class: "muted small" }, [sub.author, CATEGORIES[v.category]].filter(Boolean).join(" · ")))),
      v.behaviour.length ? el("div", { class: "row bchips" }, v.behaviour.map(behaviourChip)) : null,
      el("div", { class: "pshots" }, shots.length ? shots : el("p", { class: "muted small" }, "No screenshots picked.")),
      el("div", { class: "pdesc" }, v.description.split(/\n\s*\n/).filter((p) => p.trim()).map((p) => el("p", {}, p.trim()))),
      v.tags.length ? el("div", { class: "row" }, v.tags.map((t) => el("span", { class: "chip" }, CATEGORIES[t] || t))) : null),
  ];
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
