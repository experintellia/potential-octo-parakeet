#!/usr/bin/env python3
"""Build the store catalog: site/apps/* and site/apps.json.

Two sources:
- catalog.json: real apps, fetched from each repo's newest GitHub release that has
  the .xdc asset, and served from this site (same origin, so Web Share and the
  Delta Chat app picker both work without CORS or redirect surprises).
- apps-src/<id>/: tiny test apps, zipped here, for testing the install path.

For every app it reads manifest.toml and the icon out of the .xdc and detects
which webxdc APIs the code uses, turning that into tags. That detection only
greps the bundled code: it can be fooled, and it can't tell whether a feature works.

Stdlib only, so it runs in CI without installs. Set GITHUB_TOKEN to avoid API rate limits.
"""
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import tomllib
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "apps-src"
OUT = ROOT / "site" / "apps"

# API call pattern -> tag shown in the store
API_TAGS = {
    r"\bsendUpdate\s*\(": "shared-state",
    r"\bsetUpdateListener\s*\(": "shared-state",
    r"\bjoinRealtimeChannel\s*\(": "realtime",
    r"\bsendToChat\s*\(": "send-to-chat",
    r"\bimportFiles\s*\(": "file-import",
}
FIXED_DATE = (2026, 1, 1, 0, 0, 0)  # reproducible zips for test apps


def http_get(url: str, accept: str = "application/json") -> bytes:
    req = urllib.request.Request(url, headers={"Accept": accept, "User-Agent": "xdc-store-build"})
    token = os.environ.get("GITHUB_TOKEN")
    if token and url.startswith("https://api.github.com/"):
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=120) as res:
        return res.read()


def inspect_xdc(data: bytes) -> dict:
    """Read manifest, icon and API usage out of a .xdc."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = set(z.namelist())
        manifest = tomllib.loads(z.read("manifest.toml").decode()) if "manifest.toml" in names else {}
        icon = None
        for cand in ("icon.png", "icon.jpg"):
            if cand in names:
                icon = (cand.rsplit(".", 1)[1], z.read(cand))
                break
        text = "".join(
            z.read(n).decode(errors="ignore") for n in names if n.endswith((".html", ".js", ".mjs"))
        )
    detected = sorted({tag for pat, tag in API_TAGS.items() if re.search(pat, text)})
    return {"manifest": manifest, "icon": icon, "detected_tags": detected}


def write_app(app_id: str, data: bytes, meta: dict) -> dict:
    info = inspect_xdc(data)
    (OUT / f"{app_id}.xdc").write_bytes(data)
    icon_path = None
    if info["icon"]:
        ext, blob = info["icon"]
        icon_path = f"apps/{app_id}.{ext}"
        (OUT / f"{app_id}.{ext}").write_bytes(blob)
    entry = {
        "id": app_id,
        "name": meta.get("name") or info["manifest"].get("name") or app_id,
        "description": meta.get("description", ""),
        "category": meta.get("category", "other"),
        "tags": meta.get("tags", []),
        "detected_tags": info["detected_tags"],
        "source_code_url": info["manifest"].get("source_code_url") or meta.get("source_code_url"),
        "version": meta.get("version"),
        "released": meta.get("released"),
        "section": meta.get("section", "apps"),
        "xdc": f"apps/{app_id}.xdc",
        "icon": icon_path,
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }
    print(f"  {app_id}: {len(data)} bytes, tags={info['detected_tags']}")
    return entry


def build_catalog_apps() -> list[dict]:
    catalog = json.loads((ROOT / "catalog.json").read_text())
    apps = []
    for item in catalog["apps"]:
        repo = item["repo"]
        try:
            repo_info = json.loads(http_get(f"https://api.github.com/repos/{repo}"))
            releases = json.loads(http_get(f"https://api.github.com/repos/{repo}/releases?per_page=20"))
            asset = release = None
            for rel in releases:  # newest first; pre-releases count, drafts don't
                if rel.get("draft"):
                    continue
                xdcs = [a for a in rel["assets"] if a["name"].endswith(".xdc")]
                if item.get("asset"):
                    xdcs = [a for a in xdcs if a["name"] == item["asset"]]
                if len(xdcs) == 1:
                    asset, release = xdcs[0], rel
                    break
            if not asset:
                print(f"  skip {repo}: no release with a matching .xdc", file=sys.stderr)
                continue
            data = http_get(asset["url"], accept="application/octet-stream")
            app_id = asset["name"][:-4] if item.get("asset") else repo.split("/")[1].lower()
            meta = {
                **item,
                "description": item.get("description") or repo_info.get("description") or "",
                "source_code_url": repo_info["html_url"],
                "version": release["tag_name"],
                "released": release["published_at"][:10],
            }
            apps.append(write_app(app_id, data, meta))
        except Exception as e:  # one broken repo shouldn't take the store down
            print(f"  skip {repo}: {e}", file=sys.stderr)
    return apps


def build_test_apps() -> list[dict]:
    apps = []
    for app_dir in sorted(p for p in SRC.iterdir() if p.is_dir()):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted(app_dir.rglob("*")):
                if f.is_file() and f.name != "store.json":
                    info = zipfile.ZipInfo(str(f.relative_to(app_dir)), FIXED_DATE)
                    info.compress_type = zipfile.ZIP_DEFLATED
                    z.writestr(info, f.read_bytes())
        meta = json.loads((app_dir / "store.json").read_text())
        meta["section"] = "test"
        apps.append(write_app(app_dir.name, buf.getvalue(), meta))
    return apps


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    print("catalog apps:")
    apps = build_catalog_apps()
    print("test apps:")
    apps += build_test_apps()
    (ROOT / "site" / "apps.json").write_text(json.dumps({"apps": apps}, indent=2) + "\n")


if __name__ == "__main__":
    main()
