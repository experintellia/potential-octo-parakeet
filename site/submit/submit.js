// Guided submit form: builds catalog/<id>.json, checks it with the same rules as CI (schema.js) and
// opens GitHub's "new file" page with it, which forks the repository and proposes a pull request.
import { CATEGORIES, TOPICS, BEHAVIOURS, BEHAVIOUR_ICONS, BEHAVIOUR_GROUPS, SHARES_NOTHING, NEEDS_UPDATES, NEEDS_REALTIME, LIMITS, validate, toFile } from "./schema.js";

const $ = (s) => document.querySelector(s);
const form = $("#form");
const REPO = document.querySelector('meta[name="xdcstore-repo"]').content;
const BRANCH = document.querySelector('meta[name="xdcstore-branch"]').content;
const SERVICE = (document.querySelector('meta[name="xdcstore-service"]')?.content || "").replace(/\/+$/, "");
const DRAFT = "xdcstore-submit-draft";
const PROFILE = "xdcstore-developer";

// ---------- step 1: the developer profile (once; becomes part of the store account later) ----------
const devForm = $("#dev");
function loadProfile() {
  try { return JSON.parse(localStorage.getItem(PROFILE) || "null"); } catch { return null; }
}
let profile = loadProfile();
function showProfile() {
  const has = Boolean(profile?.name);
  devForm.hidden = has;
  form.hidden = !has;
  $("#dev-summary").hidden = !has;
  if (has) $("#dev-shown").textContent = profile.name;
  devForm.elements.namedItem("dev_name").value = profile?.name || "";
  devForm.elements.namedItem("dev_donate").value = profile?.donate || "";
  devForm.elements.namedItem("dev_url").value = profile?.url || "";
}
devForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const name = devForm.elements.namedItem("dev_name").value.trim();
  const donate = devForm.elements.namedItem("dev_donate").value.trim();
  const url = devForm.elements.namedItem("dev_url").value.trim();
  const bad = (u) => u && !/^https:\/\/\S+$/.test(u);
  if (!name || bad(donate) || bad(url)) { devForm.reportValidity(); return; }
  profile = { name, ...(url ? { url } : {}), ...(donate ? { donate } : {}) };
  try { localStorage.setItem(PROFILE, JSON.stringify(profile)); } catch { /* private mode: kept for this visit */ }
  showProfile();
  update();
});
$("#dev-edit").addEventListener("click", () => { devForm.hidden = false; form.hidden = true; $("#dev-summary").hidden = true; });
if (SERVICE) $("#source-upload").hidden = false;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) e.setAttribute(k, v === true ? "" : v);
  e.append(...kids);
  return e;
}

// categories, topic chips and behaviours come from the shared schema
const cat = $("#category");
cat.append(el("option", { value: "" }, "Choose…"), ...Object.entries(CATEGORIES).map(([id, label]) => el("option", { value: id }, label)));
const topicLabel = (t) => CATEGORIES[t] || t.replace("game:", "").replace(/^./, (c) => c.toUpperCase());
function drawTags() {
  const checked = new Set([...form.querySelectorAll('input[name="tags"]:checked')].map((i) => i.value));
  const options = [...TOPICS, ...Object.keys(CATEGORIES).filter((c) => c !== cat.value)];
  $("#tags").replaceChildren(...options.map((t) => el("label", { class: "chip" },
    el("input", { type: "checkbox", name: "tags", value: t, checked: checked.has(t) }), topicLabel(t))));
}
const needs = (b) => (NEEDS_UPDATES.includes(b) ? "uses webxdc.sendUpdate" : NEEDS_REALTIME.includes(b) ? "uses webxdc.joinRealtimeChannel" : "");
const SVG = "http://www.w3.org/2000/svg";
function behaviourTile(id) {
  const [label, text] = BEHAVIOURS[id], [path, color] = BEHAVIOUR_ICONS[id];
  const ic = el("span", { class: "fi", "aria-hidden": "true" });
  ic.style.setProperty("--c", color);
  const svg = document.createElementNS(SVG, "svg"), p = document.createElementNS(SVG, "path");
  svg.setAttribute("viewBox", "0 0 24 24"); p.setAttribute("d", path); svg.append(p); ic.append(svg);
  return el("label", { class: "behaviour" },
    el("input", { type: "checkbox", name: "behaviour", value: id }), ic,
    el("span", { class: "bt" }, el("b", {}, label), el("span", {}, text), needs(id) ? el("small", {}, needs(id)) : ""));
}
// Groups per kind; a behaviour in both (solo, live-only, this-device-only) keeps its tick when the kind changes.
function drawBehaviours() {
  const kind = form.elements.namedItem("kind").value;
  const ticked = new Set([...form.querySelectorAll('input[name="behaviour"]:checked')].map((i) => i.value));
  $("#behaviour").replaceChildren(...BEHAVIOUR_GROUPS[kind].map(([title, ids]) => el("div", { class: "bgroup" },
    el("h3", {}, title), el("div", { class: "btiles" }, ...ids.map(behaviourTile)))));
  for (const i of form.querySelectorAll('input[name="behaviour"]')) i.checked = ticked.has(i.value);
}
// "Just for you" and the sharing behaviours exclude each other: ticking one unticks the others.
$("#behaviour").addEventListener("change", (e) => {
  const t = e.target;
  if (t.name !== "behaviour" || !t.checked) return;
  const solo = SHARES_NOTHING.includes(t.value) && t.value === "solo";
  for (const i of form.querySelectorAll('input[name="behaviour"]:checked'))
    if (i !== t && (solo ? !SHARES_NOTHING.includes(i.value) : i.value === "solo")) i.checked = false;
});
for (const r of form.querySelectorAll('input[name="kind"]')) r.addEventListener("change", drawBehaviours);
// the category says most of the time whether it's a game
cat.addEventListener("change", () => { form.elements.namedItem("kind").value = cat.value === "game" ? "game" : "app"; drawBehaviours(); });

function collect() {
  const f = new FormData(form);
  const get = (k) => (f.get(k) || "").toString().trim();
  const sub = { subtitle: get("subtitle"), description: get("description"), category: get("category") };
  const source = f.get("source");
  if (source === "repo" || source === "codeberg") {
    const host = source === "codeberg" ? (get("forge") || "codeberg.org").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") : "github.com";
    sub.repo = get("repo").replace(/^https?:\/\/[^/]+\//, "").replace(/\/+$/, "").replace(/\.git$/, "");
    if (host !== "github.com") sub.forge = host;
    if (get("asset")) sub.asset = get("asset");
  } else if (source === "upload") {
    sub.upload = true;
    if (get("upload_source_code_url")) sub.source_code_url = get("upload_source_code_url");
  } else {
    sub.xdc_url = get("xdc_url");
    sub.source_code_url = get("source_code_url");
  }
  if (get("app_name")) sub.name = get("app_name");
  if (profile?.name) sub.author = profile.name;
  if (profile?.url) sub.author_url = profile.url;
  if (profile?.donate) sub.donate = profile.donate;
  for (const k of ["license", "contact_note"]) if (get(k)) sub[k] = get(k);
  const tags = f.getAll("tags").map(String), behaviour = [...form.querySelectorAll('input[name="behaviour"]:checked')].map((i) => i.value);
  if (tags.length) sub.tags = tags;
  if (behaviour.length) sub.behaviour = behaviour;
  const shots = get("screenshot_urls").split(/\s+/).filter(Boolean);
  if (shots.length) sub.screenshot_urls = shots;
  return { id: get("app_id"), sub };
}

function update() {
  const source = form.elements.namedItem("source").value;
  for (const d of form.querySelectorAll("[data-source]")) d.hidden = !d.dataset.source.split(" ").includes(source);
  const { id, sub } = collect();
  const problems = validate(sub, id || undefined);
  if (!id) problems.unshift("Choose an app id.");
  const upload = source === "upload";
  if (upload) {
    const file = form.elements.namedItem("xdc_file").files[0];
    if (!file) problems.push("Choose the .xdc file.");
    else if (file.size > 20 * 1024 * 1024) problems.push("The .xdc is larger than 20 MB.");
  }
  $("#open-pr").hidden = upload;
  $("#upload").hidden = !upload;
  $("#accept-row").hidden = !upload;
  $("#github-hint").hidden = upload;
  $("#upload").disabled = problems.length > 0 || !form.elements.namedItem("accept_public").checked;
  $("#problems").replaceChildren(...problems.map((p) => el("li", {}, p)));
  const file = toFile(sub);
  $("#preview").textContent = `catalog/${id || "<app id>"}.json\n\n${file}`;
  const link = $("#open-pr");
  if (problems.length || upload) {
    link.removeAttribute("href");
    link.setAttribute("aria-disabled", "true");
  } else {
    const q = new URLSearchParams({ filename: `catalog/${id}.json`, value: file, message: `Add ${sub.name || id}` });
    link.href = `https://github.com/${REPO}/new/${BRANCH}?${q}`;
    link.setAttribute("aria-disabled", "false");
  }
  try { localStorage.setItem(DRAFT, JSON.stringify({ id, source, sub })); } catch { /* private mode */ }
}

function restore() {
  let d;
  try { d = JSON.parse(localStorage.getItem(DRAFT) || "null"); } catch { return; }
  if (!d) return;
  const field = (k) => form.elements.namedItem(k);
  field("app_id").value = d.id || "";
  field("source").value = d.source || "repo";
  if (d.sub?.forge) field("forge").value = d.sub.forge;
  const s = d.sub || {};
  if (s.name) field("app_name").value = s.name;
  if (s.upload && s.source_code_url) field("upload_source_code_url").value = s.source_code_url;
  if (d.source === "upload" && !SERVICE) field("source").value = "repo";
  for (const k of ["repo", "asset", "xdc_url", "source_code_url", "subtitle", "description", "category", "license", "contact_note"])
    if (s[k] && field(k)) field(k).value = s[k];
  field("screenshot_urls").value = (s.screenshot_urls || []).join("\n");
  drawTags();
  for (const i of form.querySelectorAll('input[name="tags"]')) i.checked = (s.tags || []).includes(i.value);
  const b = s.behaviour || [];
  form.elements.namedItem("kind").value = s.category === "game" || b.some((x) => BEHAVIOUR_GROUPS.game[0][1].includes(x) && x !== "solo") ? "game" : "app";
  drawBehaviours();
  for (const i of form.querySelectorAll('input[name="behaviour"]')) i.checked = b.includes(i.value);
}

cat.addEventListener("change", drawTags);
form.addEventListener("input", update);
form.addEventListener("change", update);
form.addEventListener("submit", (e) => e.preventDefault());
$("#copy").addEventListener("click", async () => {
  const { sub } = collect();
  await navigator.clipboard.writeText(toFile(sub)).then(() => { $("#copy").textContent = "Copied"; }, () => { $("#copy").textContent = "Copy failed"; });
  setTimeout(() => { $("#copy").textContent = "Copy the file"; }, 2000);
});
// Upload: the service checks the basics and opens the pull request itself (server/src/submit.rs).
$("#upload").addEventListener("click", async () => {
  const { id, sub } = collect();
  delete sub.upload;
  const body = new FormData();
  body.set("app_id", id);
  body.set("meta", JSON.stringify(sub));
  body.set("accept_public", "1");
  body.set("xdc", form.elements.namedItem("xdc_file").files[0]);
  const status = $("#upload-status");
  $("#upload").disabled = true;
  status.textContent = "Sending…";
  try {
    const res = await fetch(`${SERVICE}/api/submit`, { method: "POST", body });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      status.textContent = [out.error || `The store answered ${res.status}.`, ...(out.problems || [])].join(" ");
      $("#upload").disabled = false;
      return;
    }
    status.replaceChildren("Sent. Your pull request is ", el("a", { href: out.url, target: "_blank", rel: "noopener" }, `#${out.number}`),
      ". The checks run there; a reviewer takes it from there.");
    try { localStorage.removeItem(DRAFT); } catch { /* private mode */ }
  } catch {
    status.textContent = "Couldn't reach the store's service. Try again later.";
    $("#upload").disabled = false;
  }
});
drawTags();
drawBehaviours();
showProfile();
restore();
update();
