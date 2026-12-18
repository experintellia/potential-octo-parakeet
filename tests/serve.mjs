// Serves site/ for the end-to-end tests, with tests/fixtures/apps.json as the catalog,
// so the tests never depend on a build or the network.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.join(here, "..", "site");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".webmanifest": "application/manifest+json", ".xdc": "application/octet-stream" };
const port = Number(process.env.PORT || 4173);

http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  // the catalog and app files come from tests/fixtures, everything else from site/
  const fixtures = path.join(here, "fixtures");
  const file = p === "/apps.json" || p.startsWith("/apps/") ? path.join(fixtures, p) : path.join(site, p);
  if (!file.startsWith(site) && !file.startsWith(fixtures)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
  // XDCSTORE_SERVICE: the store talks to that service for signing in, rating and reviewing
  if (process.env.XDCSTORE_SERVICE && file === path.join(site, "index.html"))
    return res.end(fs.readFileSync(file, "utf8").replace('<meta name="xdcstore-service" content="">', `<meta name="xdcstore-service" content="${process.env.XDCSTORE_SERVICE}">`));
  fs.createReadStream(file).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`test server on http://127.0.0.1:${port}`));
