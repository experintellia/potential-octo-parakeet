// One small interface over the AI providers the pipeline can use. The store operator picks one with
// environment variables (in CI: repository secrets/variables), nothing is hard-wired:
//
//   AI_PROVIDER   anthropic | openai          (openai = any OpenAI-compatible chat API, e.g. a Hetzner
//                                              or self-hosted endpoint; set AI_BASE_URL for those)
//   AI_API_KEY    the token                   (falls back to ANTHROPIC_API_KEY / OPENAI_API_KEY)
//   AI_MODEL      model id                    (anthropic default: claude-opus-5-5; required for openai)
//   AI_BASE_URL   API base URL                (openai default: https://api.openai.com/v1)
//
// Without a token the AI steps are skipped and the pipeline falls back to plain checks and screenshots.
import Anthropic from "@anthropic-ai/sdk";

export function aiConfig(env = process.env) {
  const provider = (env.AI_PROVIDER || (env.ANTHROPIC_API_KEY ? "anthropic" : env.OPENAI_API_KEY ? "openai" : "anthropic")).toLowerCase();
  const key = env.AI_API_KEY || (provider === "anthropic" ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY) || "";
  if (!["anthropic", "openai"].includes(provider)) throw new Error(`AI_PROVIDER must be anthropic or openai, not "${provider}"`);
  const model = env.AI_MODEL || (provider === "anthropic" ? "claude-opus-5-5" : "");
  if (key && !model) throw new Error("AI_MODEL is required for AI_PROVIDER=openai");
  const baseURL = env.AI_BASE_URL || (provider === "openai" ? "https://api.openai.com/v1" : undefined);
  return { enabled: Boolean(key), provider, key, model, baseURL };
}

/**
 * Ask the model once. `parts` is a list of {text} or {image: Buffer, mime}. Returns the reply text.
 * The reply is expected to be JSON when `json` is set; use parseJson() on it.
 */
export async function ask(cfg, { system, parts, maxTokens = 16000 }) {
  if (!cfg.enabled) throw new Error("AI is not configured");
  return cfg.provider === "anthropic" ? askAnthropic(cfg, system, parts, maxTokens) : askOpenAI(cfg, system, parts, maxTokens);
}

async function askAnthropic(cfg, system, parts, maxTokens) {
  const client = new Anthropic({ apiKey: cfg.key, ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}) });
  const content = parts.map((p) => p.image
    ? { type: "image", source: { type: "base64", media_type: p.mime || "image/jpeg", data: p.image.toString("base64") } }
    : { type: "text", text: p.text });
  const params = {
    model: cfg.model, max_tokens: maxTokens, system,
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
    messages: [{ role: "user", content }],
  };
  // On current models a declined request can be retried on a fallback model by the API itself.
  const fallback = /^claude-(opus-5|fable-5|sonnet-5-5)/.test(cfg.model);
  const msg = fallback
    ? await client.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }).finalMessage()
    : await client.messages.stream(params).finalMessage();
  if (msg.stop_reason === "refusal") throw new Error(`the model declined (${msg.stop_details?.category || "no category"})`);
  return msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

async function askOpenAI(cfg, system, parts, maxTokens) {
  const content = parts.map((p) => p.image
    ? { type: "image_url", image_url: { url: `data:${p.mime || "image/jpeg"};base64,${p.image.toString("base64")}` } }
    : { type: "text", text: p.text });
  const res = await fetch(`${cfg.baseURL.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({ model: cfg.model, max_tokens: maxTokens, messages: [{ role: "system", content: system }, { role: "user", content }] }),
  });
  if (!res.ok) throw new Error(`AI API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

/** The first JSON object in a reply (models sometimes wrap it in prose or a code fence). */
export function parseJson(text) {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("no JSON in the reply");
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error("unterminated JSON in the reply");
}
