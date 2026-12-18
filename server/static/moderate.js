// Moderation UI. Reviews, names and handles are written by other people, so they only ever go into
// the page as text, never as HTML.
"use strict";

const $ = (s, r = document) => r.querySelector(s);
const main = $("#main");
let me = null, store = null, reasons = [];
let tab = location.hash.slice(1) || "waiting";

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
  if (res.status === 401) { location.href = "/login?next=/moderate"; throw new Error("signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}
function toast(text) {
  const t = el("div", { class: "toast", role: "status" }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 3000);
}

const REASON = { spam: "Spam or advertising", "off-topic": "Not about the app", abusive: "Abusive or hateful",
  "personal-data": "Personal data", other: "Other" };
const DAY = 86400;
function ago(t) {
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < DAY) return `${Math.round(s / 3600)} h ago`;
  if (s < 60 * DAY) return `${Math.round(s / DAY)} days ago`;
  return new Date(t * 1000).toLocaleDateString();
}
function age(t) {
  if (t == null) return null;
  const d = (Date.now() / 1000 - t) / DAY;
  if (d < 1) return "made today";
  if (d < 60) return `${Math.round(d)} days old`;
  if (d < 730) return `${Math.round(d / 30)} months old`;
  return `${Math.round(d / 365)} years old`;
}
const stars = (n) => el("span", { class: "mstars", "aria-label": n ? `${n} of 5 stars` : "no rating" }, "★".repeat(n || 0), el("i", {}, "★".repeat(5 - (n || 0))));
// Delta Chat has no handle, only a name; the key fingerprint isn't shown
const handleOf = (identity) => identity.startsWith("fedi:") ? identity.slice(5) : "";

// ---------- reviews ----------
function authorLine(a) {
  const young = a.account_created_at != null && Date.now() / 1000 - a.account_created_at < 30 * DAY;
  const quiet = a.post_count != null && a.post_count < 5;
  const facts = [
    el("span", {}, el("b", {}, a.name), " ", el("span", { class: "muted" }, handleOf(a.identity))),
    a.instance === "deltachat" ? el("span", { class: "muted" }, "Delta Chat (no account age)") : null,
    age(a.account_created_at) ? el("span", { class: young ? "flag" : "muted" }, `account ${age(a.account_created_at)}`) : null,
    a.post_count != null ? el("span", { class: quiet ? "flag" : "muted" }, `${a.post_count} posts`) : null,
    el("span", { class: "muted" }, `gave ${a.helpful_given} helpful vote${a.helpful_given === 1 ? "" : "s"}`),
    el("span", { class: a.rejected ? "flag" : "muted" }, a.reviews <= 1 ? "first review" : `${a.reviews} reviews, ${a.approved} published${a.rejected ? `, ${a.rejected} not` : ""}`),
  ];
  return el("div", { class: "author" }, el("span", { class: "avatar", "aria-hidden": "true" }, (a.name.trim()[0] || "?").toUpperCase()),
    el("div", { class: "facts" }, ...facts.filter(Boolean)));
}
function statusBadge(r) {
  if (r.status === "pending") return el("span", { class: "badge warn" }, "waiting");
  if (r.status === "approved") return el("span", { class: "badge ok" }, "published");
  return el("span", { class: "badge error" }, `not published: ${r.reason || "?"}`);
}
function reviewCard(r) {
  const appLink = store ? el("a", { href: `${store}/#app/${encodeURIComponent(r.app_id)}`, target: "_blank", rel: "noopener" }, r.app_id, " ↗") : r.app_id;
  const card = el("article", { class: "card mcard", "data-id": r.id });
  const takeDown = r.status === "approved";
  // Rejecting is its own step: the reasons only appear after "Don't publish…" is pressed,
  // so they can't be read as reasons for publishing.
  const reasonName = `why-${r.id}`;
  const reasonList = el("div", { class: "reasons", role: "radiogroup", "aria-label": "Reason" },
    ...reasons.map((x) => el("label", { class: "reason" }, el("input", { type: "radio", name: reasonName, value: x }), " ", REASON[x] || x)));
  const note = el("input", { placeholder: "Note to the author (optional)", maxlength: "500", "aria-label": "Note to the author" });
  const picked = () => reasonList.querySelector("input:checked")?.value || "";
  const decide = async (action) => {
    if (action === "reject" && !picked()) { reasonList.querySelector("input")?.focus(); return toast("Pick a reason first."); }
    try {
      // updated_at: the server refuses if the author edited the review since this page loaded it
      await api(`/api/moderation/reviews/${r.id}`, action === "reject"
        ? { action, updated_at: r.updated_at, reason: picked(), note: note.value || undefined }
        : { action, updated_at: r.updated_at });
      card.replaceChildren(el("p", { class: "muted done" }, action === "approve" ? "Published. " : "Not published. ",
        el("button", { class: "link", onclick: undo }, "Undo")));
      refreshCounts();
    } catch (e) { toast(e.message); }
  };
  // Undo puts the review back where it was: waiting, or published with its reports open
  const undo = async () => {
    try {
      const { status } = await api(`/api/moderation/reviews/${r.id}`, { action: "reopen", updated_at: r.updated_at });
      card.replaceWith(reviewCard({ ...r, status, reason: null, note: null,
        moderated_by: status === "pending" ? null : r.moderated_by }));
      toast(status === "pending" ? "Back in Waiting." : "Back in Reported.");
      refreshCounts();
    } catch (e) { toast(e.message); }
  };
  const own = me && r.author.id === me.id;
  const rejectLabel = takeDown ? "Take down" : "Don't publish";
  const rejectPanel = el("fieldset", { class: "reject", hidden: "" },
    el("legend", {}, takeDown ? "Why take it down?" : "Why not publish it?"),
    reasonList, note,
    el("div", { class: "row" },
      el("button", { class: "btn danger solid", onclick: () => decide("reject") }, rejectLabel),
      el("button", { class: "btn", onclick: () => { rejectPanel.hidden = true; actions.hidden = false; } }, "Cancel")));
  const keepLabel = takeDown ? "Keep published" : "Publish";
  const actions = el("div", { class: "row mactions" },
    el("button", { class: "btn primary", onclick: () => decide("approve") }, keepLabel),
    el("button", { class: "btn danger",
      onclick: () => { actions.hidden = true; rejectPanel.hidden = false; reasonList.querySelector("input")?.focus(); } }, `${rejectLabel}…`));
  card.append(...[
    el("div", { class: "mhead" }, stars(r.stars), el("span", { class: "app" }, appLink), el("span", { class: "muted" }, ago(r.updated_at)), statusBadge(r)),
    el("p", { class: "body" }, r.body),
    r.helpful ? el("p", { class: "muted small" }, `${r.helpful} found it helpful`) : null,
    r.reports.length ? el("p", { class: "reports" }, "Reported: ", r.reports.map(([why, n]) => `${n}× ${REASON[why] || why}`).join(", ")) : null,
    r.note ? el("p", { class: "muted" }, `Note: ${r.note}`) : null,
    r.moderated_by ? el("p", { class: "muted small" }, `${r.status === "approved" ? "Published" : "Not published"} by ${r.moderated_by}, ${ago(r.moderated_at)}`) : null,
    authorLine(r.author),
    ...(own ? [el("p", { class: "muted own" }, "This is your own review. Another moderator decides on it.")] : [actions, rejectPanel]),
  ].filter(Boolean));
  return card;
}

// ---------- votes ----------
function votesView(votes) {
  const byServer = new Map();
  for (const v of votes) byServer.set(v.instance, (byServer.get(v.instance) || 0) + 1);
  const servers = [...byServer].sort((a, b) => b[1] - a[1]);
  return [
    el("p", { class: "muted" }, "The newest star ratings, with what was known about each account when it voted. Every vote counts the same for now."),
    el("div", { class: "chips" }, ...servers.map(([s, n]) => el("span", { class: "chip" }, s === "deltachat" ? "Delta Chat" : s, el("b", {}, ` ${n}`)))),
    el("div", { class: "card tablewrap" }, el("table", { class: "votes" },
      el("thead", {}, el("tr", {}, ...["App", "Stars", "Who", "Server", "Account", "Posts", "When"].map((h) => el("th", {}, h)))),
      el("tbody", {}, ...votes.map((v) => el("tr", {},
        el("td", {}, v.app_id), el("td", {}, stars(v.stars)), el("td", {}, v.name),
        el("td", {}, v.instance === "deltachat" ? "Delta Chat" : v.instance),
        el("td", {}, age(v.account_created_at) || "–"), el("td", {}, v.post_count ?? "–"), el("td", {}, ago(v.at))))))),
  ];
}

// ---------- people ----------
async function peopleView() {
  const box = el("div", { class: "list" });
  const search = el("input", { type: "search", placeholder: "Search by name or handle", "aria-label": "Search people" });
  const load = async () => {
    const { users } = await api(`/api/moderation/users?q=${encodeURIComponent(search.value)}`);
    box.replaceChildren(...(users.length ? users.map((u) => {
      const sel = el("select", { "aria-label": `Role of ${u.name}`, disabled: u.id === me.id || null },
        ...["user", "moderator", "reviewer"].map((r) => el("option", { value: r, selected: u.role === r || null }, r)));
      sel.addEventListener("change", async () => {
        try {
          const { configured_role: conf } = await api(`/api/moderation/users/${u.id}/role`, { role: sel.value });
          toast(conf ? `${u.name} is now ${sel.value} until their next sign-in: the server's configuration makes them ${conf} again.`
            : `${u.name} is now ${sel.value}.`);
        } catch (e) { toast(e.message); }
      });
      return el("div", { class: "card person" }, el("span", { class: "avatar", "aria-hidden": "true" }, (u.name.trim()[0] || "?").toUpperCase()),
        el("div", {}, el("b", {}, u.name), el("br"), el("span", { class: "muted" }, handleOf(u.identity))), sel);
    }) : [el("p", { class: "muted" }, "Nobody found.")]));
  };
  let t;
  search.addEventListener("input", () => { clearTimeout(t); t = setTimeout(load, 250); });
  await load();
  return [el("p", { class: "muted" }, "Moderators check written reviews. Reviewers also review app submissions and give roles. Roles in the server's configuration come back at the next sign-in."), search, box];
}

// ---------- page ----------
let counts = { waiting: 0, reported: 0 };
async function refreshCounts() {
  try { ({ counts } = await api("/api/moderation/queue?limit=0")); drawTabs(); } catch {}
}
function drawTabs() {
  const tabs = [["waiting", `Waiting (${counts.waiting})`], ["reported", `Reported (${counts.reported})`], ["decided", "Decided"], ["votes", "Votes"]];
  if (me.role === "reviewer") tabs.push(["people", "People"]);
  const bar = $(".tabs") || el("div", { class: "tabs", role: "tablist" });
  bar.replaceChildren(...tabs.map(([k, label]) => el("button", { role: "tab", "aria-selected": String(k === tab), "data-key": k,
    onclick: () => { tab = k; history.replaceState(null, "", `#${k}`); show(); } }, label)));
  return bar;
}
async function show() {
  const body = el("div", { id: "tabbody" }, el("p", { class: "muted" }, "Loading…"));
  main.replaceChildren(el("h1", {}, "Reviews"), drawTabs(), body);
  try {
    if (tab === "votes") return body.replaceChildren(...votesView((await api("/api/moderation/votes")).votes));
    if (tab === "people") return body.replaceChildren(...await peopleView());
    const data = await api(`/api/moderation/queue?status=${tab}`);
    ({ counts, reasons, store } = data);
    drawTabs();
    const empty = { waiting: "Nothing waiting. New reviews show up here before anyone else sees them.",
      reported: "No reports. Published reviews that readers report show up here.", decided: "Nothing decided yet." }[tab];
    body.replaceChildren(...(data.reviews.length ? data.reviews.map(reviewCard) : [el("p", { class: "muted empty" }, empty)]));
  } catch (e) {
    body.replaceChildren(el("p", { class: "warn" }, e.status === 403 ? "Your account isn't a moderator." : e.message));
  }
}

api("/api/me").then((m) => {
  me = m;
  $("#me").textContent = `${m.name} · ${m.role}`;
  $("#nav-review").hidden = m.role !== "reviewer";
  show();
}).catch(() => {});
