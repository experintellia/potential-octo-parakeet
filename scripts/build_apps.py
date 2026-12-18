#!/usr/bin/env python3
"""Build the store catalog: site/apps/* and site/apps.json.

Apps come from catalog.json: each repo's newest GitHub release that has the .xdc
asset is fetched and served from this site (same origin, so Web Share and the
Delta Chat app picker both work without CORS or redirect surprises).

For every app it reads manifest.toml and the icon out of the .xdc and detects
which webxdc APIs the code uses, turning that into tags. That detection only
greps the bundled code: it can be fooled, and it can't tell whether a feature works.

It also writes site/xdcget-lock.json, the list format Delta Chat Desktop's app
picker reads (it appends "xdcget-lock.json" to the configured App Picker URL).

Stdlib only, so it runs in CI without installs. Set GITHUB_TOKEN to avoid API rate limits.
Set STORE_BASE_URL to the public URL of site/ (CI does), so the desktop list has absolute
download URLs.
"""
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import tomllib
import urllib.parse
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "apps"

# API call pattern -> tag shown in the store
API_TAGS = {
    r"\bsendUpdate\s*\(": "shared-state",
    r"\bsetUpdateListener\s*\(": "shared-state",
    r"\bjoinRealtimeChannel\s*\(": "realtime",
    r"\bsendToChat\s*\(": "send-to-chat",
    r"\bimportFiles\s*\(": "file-import",
}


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


def author_from_url(url: str) -> str:
    """github.com/<owner>/<repo> -> owner"""
    parts = url.split("://", 1)[-1].strip("/").split("/")
    return parts[1] if len(parts) >= 3 else ""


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
        "subtitle": meta.get("subtitle", ""),
        "description": meta.get("description", ""),
        "category": meta.get("category", "other"),
        "tags": meta.get("tags", []),
        "behaviour": meta.get("behaviour", []),
        "license": meta.get("license") or None,
        "detected_tags": info["detected_tags"],
        "source_code_url": info["manifest"].get("source_code_url") or meta.get("source_code_url"),
        "featured": bool(meta.get("featured")),
        "version": meta.get("version"),
        "released": meta.get("released"),
        "released_at": meta.get("released_at"),
        "author": author_from_url(info["manifest"].get("source_code_url") or meta.get("source_code_url") or ""),
        "screenshots": sorted(
            f"screenshots/{meta.get('screenshots', app_id)}/{f.name}"
            for f in (ROOT / "site" / "screenshots" / meta.get("screenshots", app_id)).glob("*")
            if f.suffix in {".png", ".jpg", ".webp", ".gif"}
        ) if (ROOT / "site" / "screenshots" / meta.get("screenshots", app_id)).is_dir() else [],
        "edition": meta.get("edition"),
        "xdc": f"apps/{app_id}.xdc",
        "icon": icon_path,
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }
    print(f"  {app_id}: {len(data)} bytes, tags={info['detected_tags']}")
    return entry


XDCGET_LOCK = os.environ.get("XDCGET_LOCK", "https://apps.testrun.org/xdcget-lock.json")
_official = None


def official_apps() -> dict:
    """The official webxdc app collection (xdcget-lock.json), by app_id. XDCGET_LOCK may be a URL or a file."""
    global _official
    if _official is None:
        raw = http_get(XDCGET_LOCK) if XDCGET_LOCK.startswith("https://") else pathlib.Path(XDCGET_LOCK).read_bytes()
        _official = {e["app_id"]: e for e in json.loads(raw)}
    return _official


def official_description(entry: dict) -> str:
    """The handwritten text from the official collection; its first line is the short one, the rest the long one."""
    lines = (entry.get("description") or "").strip().split("\n", 1)
    return lines[1].strip() if len(lines) > 1 and lines[1].strip() else lines[0]


def official_description_for_repo(html_url: str) -> str:
    """If a GitHub-hosted app is also in the official collection, use its handwritten description there."""
    try:
        entries = official_apps().values()
    except Exception as e:
        print(f"  official collection unavailable: {e}", file=sys.stderr)
        return ""
    want = html_url.rstrip("/").lower()
    for e in entries:
        if (e.get("source_code_url") or "").rstrip("/").lower() == want:
            return official_description(e)
    return ""


IMG_RE = re.compile(r"""!\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)|<img[^>]*?src=["']([^"']+)["']""", re.I)
SKIP_IMG = re.compile(r"icon|logo|badge|banner|shields\.io|avatar|qr|button|sponsor|donate|liberapay|ko-fi|\.svg(\?|$)", re.I)


def readme_urls(source_code_url: str) -> list[tuple[str, str]]:
    """(readme url, base url for relative paths) candidates for GitHub and Codeberg repos."""
    m = re.match(r"https://(github\.com|codeberg\.org)/([^/]+)/([^/#?]+)", source_code_url or "")
    if not m:
        return []
    host, owner, repo = m.group(1), m.group(2), m.group(3).removesuffix(".git")
    names = ("README.md", "Readme.md", "readme.md")
    if host == "github.com":
        base = f"https://raw.githubusercontent.com/{owner}/{repo}/HEAD/"
        return [(base + n, base) for n in names]
    return [(f"https://codeberg.org/{owner}/{repo}/raw/branch/{b}/{n}", f"https://codeberg.org/{owner}/{repo}/raw/branch/{b}/")
            for b in ("main", "master") for n in names]


def readme_screenshots(app_id: str, source_code_url: str, limit: int = 3) -> str | None:
    """Copy the screenshots an author shows in their README into site/screenshots/readme/<id>/.
    Returns the screenshots folder name, or None if there are none (then an automatic one is made)."""
    for readme_url, base in readme_urls(source_code_url):
        try:
            text = http_get(readme_url, accept="text/plain").decode("utf-8", "replace")
        except Exception:
            continue
        srcs = [a or b for a, b in IMG_RE.findall(text)]
        srcs = [u for u in srcs if not SKIP_IMG.search(u)]
        out = ROOT / "site" / "screenshots" / "readme" / app_id
        n = 0
        for src in dict.fromkeys(srcs):
            url = src if src.startswith("https://") else base + src.removeprefix("./").lstrip("/")
            ext = pathlib.PurePosixPath(url.split("?")[0]).suffix.lower()
            if ext not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
                continue
            try:
                blob = http_get(url, accept="image/*")
            except Exception:
                continue
            if not 2_000 < len(blob) < 5_000_000:
                continue
            n += 1
            out.mkdir(parents=True, exist_ok=True)
            (out / f"{n}{'.jpg' if ext == '.jpeg' else ext}").write_bytes(blob)
            if n >= limit:
                break
        return f"readme/{app_id}" if n else None
    return None


def build_official_app(item: dict) -> dict | None:
    """An app from the official collection, hosted wherever its author releases it (GitHub, Codeberg, ...)."""
    entry = official_apps().get(item["xdcget"])
    if not entry:
        print(f"  skip {item['xdcget']}: not in the official collection", file=sys.stderr)
        return None
    data = http_get(entry["url"], accept="application/octet-stream")
    # the first line of an xdcget description is the short one, the rest the long one
    meta = {
        **item,
        "name": item.get("name") or entry.get("name"),
        "description": item.get("description") or official_description(entry),
        "source_code_url": entry.get("source_code_url"),
        "version": entry.get("tag_name"),
        "released": (entry.get("date") or "")[:10] or None,
        "released_at": entry.get("date"),
        "official": True,
    }
    if "screenshots" not in item and item.get("readme_screenshots", True):
        folder = readme_screenshots(entry["app_id"], entry.get("source_code_url") or "")
        if folder:
            meta["screenshots"] = folder
    return write_app(entry["app_id"], data, meta)


def submitted_apps() -> list[dict]:
    """Approved submissions: one file per app in catalog/<id>.json (format: site/submit/schema.js)."""
    items = []
    for f in sorted((ROOT / "catalog").glob("*.json")):
        try:
            item = json.loads(f.read_text())
        except ValueError as e:
            print(f"  skip {f.name}: {e}", file=sys.stderr)
            continue
        item["id"] = f.stem
        items.append(item)
    return items


def check_pin(item: dict, data: bytes) -> None:
    """Reviewed submissions are pinned to the sha256 of the .xdc the reviewer saw. Anything else (a
    re-uploaded release, a changed file behind the same link) needs a new review, so it isn't shipped."""
    want = item.get("sha256")
    if want and hashlib.sha256(data).hexdigest() != want:
        raise ValueError(f"the .xdc changed since the review (sha256 is not {want[:12]}…)")


def build_url_app(item: dict) -> dict:
    """A submission with a direct https link to its .xdc (Codeberg, GitLab, own server, ...)."""
    data = http_get(item["xdc_url"], accept="application/octet-stream")
    check_pin(item, data)
    return write_app(item["id"], data, {**item, "version": item.get("version"), "released": None, "released_at": None})


def build_upload_app(item: dict) -> dict:
    """A submission whose .xdc was uploaded through the submit page and lives next to it in catalog/."""
    data = (ROOT / "catalog" / f"{item['id']}.xdc").read_bytes()
    check_pin(item, data)
    return write_app(item["id"], data, {**item, "version": item.get("version"), "released": None, "released_at": None})


def same_source(reviewed: dict, entry: dict | None) -> bool:
    """Whether a reviewed catalog/<id>.json points at the same app as its official collection entry:
    the same source repo (and forge), or for apps not on GitHub/Codeberg the same direct link."""
    if not entry:
        return False
    if reviewed.get("repo"):
        m = re.match(r"^https://([A-Za-z0-9.-]+)/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?(?:[#?].*)?$",
                     entry.get("source_code_url") or "")
        if not m:
            return False
        forge = (reviewed.get("forge") or "github.com").lower()
        return (m[1].lower(), m[2].lower()) == (forge, reviewed["repo"].lower())
    return bool(reviewed.get("xdc_url")) and reviewed["xdc_url"] == entry.get("url")


def replaces_pick(reviewed: dict, entry: dict | None) -> bool:
    """A reviewed catalog/<id>.json replaces the hand-picked official listing with the same id only when
    it came through the xdcget import ("imported": "xdcget") and points at the same source as the official
    entry. Anything else with a curated id is a collision, and the curated listing stays."""
    return reviewed.get("imported") == "xdcget" and same_source(reviewed, entry)


def build_catalog_apps() -> list[dict]:
    catalog = json.loads((ROOT / "catalog.json").read_text())
    submitted = submitted_apps()
    # An app from the official collection that went through the xdcget import and review has its own
    # catalog/<id>.json now; it replaces the hand-picked entry, which only keeps its editorial flags.
    by_id = {s["id"]: s for s in submitted}
    picked = []
    for item in catalog["apps"]:
        xid = (item.get("xdcget") or "").lower()
        reviewed = by_id.get(xid) if xid else None
        if reviewed is None:
            picked.append(item)
            continue
        try:
            entry = official_apps().get(item["xdcget"])
        except Exception as e:
            print(f"  {xid}: official collection unavailable ({e})", file=sys.stderr)
            entry = None
        if not replaces_pick(reviewed, entry):
            # never let an unrelated submission silently take over an official listing
            print(f"  skip catalog/{xid}.json: it collides with the hand-picked official app {item['xdcget']} "
                  "but isn't its xdcget import (\"imported\": \"xdcget\" and the same source)", file=sys.stderr)
            submitted.remove(reviewed)
            picked.append(item)
            continue
        for k in ("featured", "edition"):
            if k in item and k not in reviewed:
                reviewed[k] = item[k]
    apps = []
    for item in picked + submitted:
        if item.get("upload"):
            try:
                apps.append(build_upload_app(item))
            except Exception as e:
                print(f"  skip {item['id']}: {e}", file=sys.stderr)
            continue
        if "xdc_url" in item:
            try:
                apps.append(build_url_app(item))
            except Exception as e:
                print(f"  skip {item['id']}: {e}", file=sys.stderr)
            continue
        if "xdcget" in item:
            try:
                app = build_official_app(item)
                if app:
                    apps.append(app)
            except Exception as e:  # one broken app shouldn't take the store down
                print(f"  skip {item['xdcget']}: {e}", file=sys.stderr)
            continue
        repo = item["repo"]
        try:
            # GitHub, or a Forgejo/Gitea host such as codeberg.org ("forge"); both answer in the same shape here
            forge = (item.get("forge") or "github.com").lower()
            api = f"https://api.github.com/repos/{repo}" if forge == "github.com" else f"https://{forge}/api/v1/repos/{repo}"
            repo_info = json.loads(http_get(api))
            if item.get("version"):  # pinned by the review: exactly that release, never a newer one
                tag = urllib.parse.quote(item["version"], safe="")
                releases = [json.loads(http_get(f"{api}/releases/tags/{tag}"))]
            else:
                releases = json.loads(http_get(f"{api}/releases?per_page=20&limit=20"))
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
            data = http_get(asset["url"] if forge == "github.com" else asset["browser_download_url"], accept="application/octet-stream")
            check_pin(item, data)
            app_id = item.get("id") or (asset["name"][:-4] if item.get("asset") else repo.split("/")[1].lower())
            meta = {
                **item,
                "description": item.get("description") or official_description_for_repo(repo_info["html_url"])
                or repo_info.get("description") or "",
                "source_code_url": repo_info["html_url"],
                # GitHub reports NOASSERTION when it can't tell which license a repo uses
                "license": item.get("license") or (((repo_info.get("license") or {}).get("spdx_id") or "") if forge == "github.com" else "").replace("NOASSERTION", ""),
                "version": release["tag_name"],
                "released": release["published_at"][:10],
                "released_at": release["published_at"],
            }
            apps.append(write_app(app_id, data, meta))
        except Exception as e:  # one broken repo shouldn't take the store down
            print(f"  skip {repo}: {e}", file=sys.stderr)
    return apps


# Delta Chat Desktop only has "tool" and "game" tabs; everything else shows under "home" only.
DESKTOP_CATEGORY = {"game": "game"}


def write_desktop_lock(apps: list[dict]) -> None:
    """Write site/xdcget-lock.json for Delta Chat Desktop's app picker.

    Desktop sorts this list by `date`, newest first, and ignores the file order,
    so editor's picks can't be pinned to the top without changing dates.
    Desktop also always loads icons from its default store, not from here.
    Desktop ignores `short_description`: it shows the first line of `description`
    as the subtitle and the rest as the description, so the tagline goes first.
    """
    base = os.environ.get("STORE_BASE_URL", "https://experintellia.github.io/potential-octo-parakeet/")
    if not base.endswith("/"):
        base += "/"
    lock = []
    for a in apps:
        first_sentence = a["description"].split(". ")[0].rstrip(".")
        tagline = a["subtitle"] or first_sentence
        lock.append({
            "app_id": a["id"],
            "tag_name": a["version"] or "",
            "url": base + a["xdc"],
            "date": a["released_at"] or "",
            # desktop lists each edition separately, so say what this one is
            "description": f"{tagline}\n{a['description']}"
                           + (f" {a['edition']['label']}: {a['edition']['note']}" if a.get("edition") and a["edition"].get("note") else ""),
            "short_description": tagline,
            "source_code_url": a["source_code_url"],
            "name": a["name"],
            "category": DESKTOP_CATEGORY.get(a["category"], "tool"),
            "cache_relname": f"{a['id']}.xdc",
            "size": a["size"],
            "icon_relname": a["icon"],  # path next to xdcget-lock.json, for when desktop loads icons from here
        })
    (ROOT / "site" / "xdcget-lock.json").write_text(json.dumps(lock, indent=2) + "\n")


def load_developers(apps: list[dict]) -> dict:
    """Per-developer extras from catalog.json, only for developers who have apps here."""
    catalog = json.loads((ROOT / "catalog.json").read_text())
    authors = {a["author"] for a in apps}
    out = {}
    for name, info in catalog.get("developers", {}).items():
        if name not in authors:
            continue
        donate = (info.get("donate") or "").strip()
        if donate and not donate.startswith("https://"):
            print(f"warning: {name}: donate link must start with https://, ignored", file=sys.stderr)
            donate = ""
        if donate:
            out[name] = {"donate": donate}
    # a submission can bring the developer's donation link; catalog.json wins if both have one
    for item in submitted_apps():
        donate = (item.get("donate") or "").strip()
        author = author_from_url(item.get("source_code_url") or (f"https://github.com/{item['repo']}" if item.get("repo") else ""))
        if author in authors and donate.startswith("https://") and author not in out:
            out[author] = {"donate": donate}
    return out


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    apps = build_catalog_apps()
    if not apps:
        sys.exit("no apps could be fetched")
    # editor's picks first, then newest release first
    apps = [a for a in apps if a["featured"]] + sorted(
        (a for a in apps if not a["featured"]), key=lambda a: a["released_at"] or "", reverse=True)
    (ROOT / "site" / "apps.json").write_text(json.dumps({"apps": apps, "developers": load_developers(apps)}, indent=2) + "\n")
    write_desktop_lock(apps)


if __name__ == "__main__":
    main()
