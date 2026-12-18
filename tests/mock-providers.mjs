// Stand-ins for the servers people sign in with, so the login tests never need the network:
// a Mastodon-compatible server, a Misskey server (MiAuth) and a deltachat-loginbot (OAuth2).
// Each one signs in whoever was set last with POST /_as {…} on it, without asking.
import http from "node:http";

function listen(port, handler) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    let body = "";
    for await (const c of req) body += c;
    const send = (code, data, headers = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(typeof data === "string" ? data : JSON.stringify(data));
    };
    try { await handler(req, url, body, send); } catch (e) { send(500, { error: String(e) }); }
  });
  return new Promise((r) => server.listen(port, "127.0.0.1", () => r(server)));
}
const form = (b) => Object.fromEntries(new URLSearchParams(b));

export async function startMocks({ mastodon = 8191, misskey = 8192, loginbot = 8193 } = {}) {
  const state = {
    mastodon: { username: "ann", display_name: "Ann Example", created_at: "2019-04-02T00:00:00.000Z", statuses_count: 812 },
    misskey: { username: "kai", name: "Kai", createdAt: "2023-01-10T00:00:00.000Z", notesCount: 40 },
    loginbot: { id: "8A1D2C3B4E5F60718293A4B5C6D7E8F901234567", username: "Simon" },
    apps: 0, revoked: 0, codes: new Map(),
  };
  const servers = [];

  servers.push(await listen(mastodon, async (req, url, body, send) => {
    const p = url.pathname;
    if (p === "/_as") return (Object.assign(state.mastodon, JSON.parse(body)), send(204, ""));
    if (p === "/_stats") return send(200, { apps: state.apps, revoked: state.revoked });
    if (p === "/.well-known/nodeinfo") return send(200, { links: [{ rel: "http://nodeinfo.diaspora.software/ns/schema/2.0", href: `http://127.0.0.1:${mastodon}/nodeinfo/2.0` }] });
    if (p === "/nodeinfo/2.0") return send(200, { software: { name: "mastodon", version: "4.3.0" } });
    if (p === "/api/v1/apps" && req.method === "POST") {
      const b = JSON.parse(body);
      if (!b.redirect_uris || !b.scopes) return send(422, { error: "missing" });
      state.apps++;
      return send(200, { client_id: `cid${state.apps}`, client_secret: "csecret", redirect_uri: b.redirect_uris });
    }
    if (p === "/oauth/authorize") {
      const code = `code-${Math.random().toString(36).slice(2)}`;
      state.codes.set(code, { ...state.mastodon });
      const to = new URL(url.searchParams.get("redirect_uri"));
      to.searchParams.set("code", code);
      to.searchParams.set("state", url.searchParams.get("state"));
      return send(302, "", { location: to.href });
    }
    if (p === "/oauth/token") {
      const f = form(body);
      const acct = state.codes.get(f.code);
      if (!acct || f.client_secret !== "csecret") return send(400, { error: "invalid_grant" });
      state.codes.delete(f.code);
      return send(200, { access_token: `tok:${acct.username}`, token_type: "Bearer" });
    }
    if (p === "/api/v1/accounts/verify_credentials") {
      const who = (req.headers.authorization || "").replace("Bearer tok:", "");
      return send(200, { id: "1", username: who, acct: who, ...state.mastodon, username: who });
    }
    if (p === "/oauth/revoke") return (state.revoked++, send(200, {}));
    send(404, { error: "not found" });
  }));

  servers.push(await listen(misskey, async (req, url, body, send) => {
    const p = url.pathname;
    if (p === "/_as") return (Object.assign(state.misskey, JSON.parse(body)), send(204, ""));
    if (p === "/.well-known/nodeinfo") return send(200, { links: [{ href: `http://127.0.0.1:${misskey}/nodeinfo/2.1` }] });
    if (p === "/nodeinfo/2.1") return send(200, { software: { name: "sharkey" } });
    let m;
    if ((m = p.match(/^\/miauth\/([^/]+)$/))) {
      state.codes.set(m[1], { ...state.misskey });
      const cb = url.searchParams.get("callback");
      return send(302, "", { location: `${cb}${cb.includes("?") ? "&" : "?"}session=${m[1]}` });
    }
    if ((m = p.match(/^\/api\/miauth\/([^/]+)\/check$/)) && req.method === "POST") {
      const u = state.codes.get(m[1]);
      return send(200, u ? { ok: true, token: "t", user: { id: "9", ...u } } : { ok: false });
    }
    send(404, { error: "not found" });
  }));

  servers.push(await listen(loginbot, async (req, url, body, send) => {
    const p = url.pathname;
    if (p === "/_as") return (Object.assign(state.loginbot, JSON.parse(body)), send(204, ""));
    if (p === "/authorize") {
      if (url.searchParams.get("client_id") !== "store") return send(400, { error: "client" });
      const code = `dc-${Math.random().toString(36).slice(2)}`;
      state.codes.set(code, { ...state.loginbot });
      const to = new URL(url.searchParams.get("redirect_uri"));
      to.searchParams.set("code", code);
      to.searchParams.set("state", url.searchParams.get("state"));
      return send(302, "", { location: to.href });
    }
    if (p === "/token" && req.method === "POST") {
      if (req.headers.authorization !== `Basic ${Buffer.from("store:s3cret").toString("base64")}`) return send(401, { error: "incorrect client secret" });
      const who = state.codes.get(form(body).code);
      if (!who) return send(401, { error: "no auth header" });
      return send(200, { access_token: "x", token_type: "bearer", expires_in: 1, info: { id: who.id, username: who.username, email: `${who.id}@shadow.invalid` } });
    }
    send(404, { error: "not found" });
  }));

  const as = (port, who) => fetch(`http://127.0.0.1:${port}/_as`, { method: "POST", body: JSON.stringify(who) });
  return {
    state,
    mastodon: `127.0.0.1:${mastodon}`, misskey: `127.0.0.1:${misskey}`, loginbot: `http://127.0.0.1:${loginbot}`,
    asMastodon: (who) => as(mastodon, who), asMisskey: (who) => as(misskey, who), asDeltaChat: (who) => as(loginbot, who),
    close: () => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
  };
}
