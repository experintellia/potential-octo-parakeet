// The AI report as a pull request comment (used by ai-run.mjs).
// The AI's text comes from untrusted input (the app's code can try to steer it), so it goes into the
// comment as plain text: no mentions, no links, no images, no HTML.
export function plain(s, max = 600) {
  return String(s ?? "").slice(0, max)
    .replace(/[<>]/g, (c) => (c === "<" ? "‹" : "›"))
    .replace(/@/g, "@\u200b")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\//gi, (m) => m.replace("//", "/\u200b/"))
    .replace(/[|`*_~#]/g, (c) => `\\${c}`)
    .replace(/\s*\n\s*/g, " ");
}

export function comment(list) {
  const out = ["<!-- xdcstore-ai-report -->", "## AI review report", "",
    "Written by an AI from the app's code and the automatic checks, to help the human reviewer. It can be wrong, and it decides nothing.", ""];
  for (const { id, ai } of list) {
    out.push(`### ${plain(id, 60)}`, "");
    if (ai.skipped) { out.push(plain(ai.skipped), ""); continue; }
    out.push(`**Risk: ${plain(ai.risk, 10)}**. ${plain(ai.summary)}`, "");
    if (ai.matches_description === false) out.push("The AI thinks the app does not match its description.", "");
    const findings = (ai.findings || []).slice(0, 15);
    if (findings.length) {
      out.push("| severity | where | finding |", "|---|---|---|");
      for (const f of findings) out.push(`| ${plain(f.severity, 10)} | ${plain(f.file, 80)}${f.line ? `:${Number(f.line) || ""}` : ""} | ${plain(f.what, 200)}${f.why ? `. ${plain(f.why, 300)}` : ""} |`);
      out.push("");
    } else out.push("No findings.", "");
    const s = ai.suggested || {};
    if (s.category || s.behaviour?.length) out.push(`Suggested: category ${plain(s.category, 30) || "-"}, behaviour ${(s.behaviour || []).map((b) => plain(b, 30)).join(", ") || "-"}.`, "");
    out.push(`<sub>${plain(ai.provider, 20)} / ${plain(ai.model, 60)}</sub>`, "");
  }
  return out.join("\n");
}
