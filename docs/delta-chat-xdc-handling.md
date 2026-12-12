# Getting a `.xdc` from a web store into Delta Chat

Goal: tap an app in a web store (ideally an installed PWA) and have it land in Delta Chat
on Android and iOS, ready to send or start in a chat.

Legend: **✅ confirmed from source**: read in the Delta Chat sources (deltachat-android
`672631d`, deltachat-ios `fcb0bf6`, both `main` on 2026-12-10). **❓ unverified**: needs testing
on a real device. Nothing here has been tested on a phone yet; the test store's
“Platform test report” box exists to collect those results.

## TL;DR

| Path | Android | iOS | Desktop |
|---|---|---|---|
| **Store set as Delta Chat's App Picker URL**, tap “Get” | ✅ should work (source) ❓ device test | ✅ should work (source) ❓ device test | ✅ desktop reads `xdcget-lock.json` from the same URL (source) ❓ device test |
| Browser/PWA download, then “open” the file | ❌ Delta Chat has no “open” handler for files | ❌ no document types registered (confirmed on device: Get downloads, Delta Chat doesn't open) | ✅ already works (per experintellia) |
| Browser/PWA **Web Share API** with the `.xdc` | ❌ probably blocked by Chrome's file type allowlist ❓ | Safari allows sharing `.xdc` ✅; Delta Chat offered only *sometimes* ❓ which payload | n/a |
| Download, then share from the Files app to Delta Chat | ✅ Delta Chat accepts any file via share ❓ file name kept? | ❓ maybe, depends on the type identifiers Files provides | n/a |

So the store should be built to work **inside Delta Chat's app picker** first, and as a
standalone PWA second.

## 1. Delta Chat's built-in app picker with a custom URL (best path)

Both mobile apps have *Settings → Advanced → App Picker URL* (default
`https://webxdc.org/apps/`). The picker is a WebView that loads that URL. The test store
shows its own URL with a copy button for this.

**Android** (`WebxdcStoreActivity.java`, `Prefs.getWebxdcStoreUrl`) ✅
- Every request (HTML, JS, JSON, images) is fetched by the Delta Chat core
  (`rpc.getHttpResponse`) and fed into the WebView. Plain static hosting works; CORS doesn't matter.
- A navigation to a URL whose path ends in `.xdc` is downloaded by the core, saved as
  `app.xdc`, and handed back to the chat as the picked attachment.
- **Any other navigation opens the external browser.** So the store must be a single page
  with no internal links. Only `.xdc` links (and deliberate external links) are allowed.
- ❓ Untested: whether `fetch()` POSTs (for ratings later) survive the interception, and
  whether a service worker registers at all. The test store skips its service worker when it
  thinks it's inside the picker.

**iOS** (`WebxdcStoreViewController.swift`) ✅
- A `WKWebView` with the configured URL. Navigation to a URL whose path extension is `xdc` is
  downloaded with `URLSession` (any host), saved under its file name, and handed to the chat.
- Navigation to the **same host** as the picker URL is allowed. Other URLs are opened
  externally if iOS can open them.
- ❓ Untested on device.

**What the store must do for this path** (the test store does all of this):
- “Get” is a plain `<a href="…/name.xdc">`. No `download` attribute, no JS download, no blob URL,
  since the native code only sees real navigations.
- The `.xdc` URL path ends in `.xdc` (query strings are fine on iOS; keep them out to be safe).
- No in-page navigation to other pages.

Limitation: the user has to set the URL once in Advanced settings. That's fine for testing and
for a “custom store” audience, but it's not a one-tap install from the open web.

## 2. Standalone PWA in the phone browser

### Android ❌/❓

- Delta Chat's manifest has **no `ACTION_VIEW` intent filter for files** (only for
  `openpgp4fpr:`, `i.delta.chat` links, proxies and account QR schemes). So tapping a downloaded
  `.xdc` in the browser's downloads or a file manager won't offer Delta Chat. ✅
- Delta Chat's `ShareActivity` accepts `ACTION_SEND` / `SEND_MULTIPLE` with `*/*`. So **sharing**
  a file to Delta Chat works from any app that can share it. ✅ The core turns a `.xdc` file into a
  webxdc message by its file name suffix, so the name must stay `*.xdc`. ❓ (behavior of core not
  re-read for this doc)
- Web Share API (`navigator.share({files})`) in Chrome only allows an allowlist of file types
  (images, audio, video, text, PDF, ...). As far as we know `.xdc` and `.zip` are not on it, so
  `canShare` should return false. ❓ The test store checks `canShare` for `.xdc` with
  `application/webxdc+zip`, `application/octet-stream` and `application/zip` and reports the result.
- Workaround: download with “Get”, then share the file from the Files app / downloads to Delta
  Chat. Two steps, but probably works. ❓
- An `intent://…#Intent;package=com.b44t.messenger;end` link could *launch* Delta Chat, but can't
  attach a file. Not useful on its own.

### iOS ❓

- Delta Chat registers **no `CFBundleDocumentTypes`**, and `SceneDelegate` only handles URL schemes
  (`openpgp4fpr`, `dcaccount`, `dclogin`, `mailto`, invite links, `chat.delta.deeplink`), not file
  URLs. So “Open in Delta Chat” from Files or Safari downloads isn't offered. ✅
- The share extension (`DcShare`) only activates when **all** attachments conform to `public.image`,
  `public.audio`, `public.movie`, `public.plain-text` or `public.url`. ✅ A `.xdc` (a zip) is none
  of those, so Delta Chat probably **doesn't appear** in the share sheet for it. ❓
  - Exception to test: sharing from the Files app may also offer a `public.file-url`, which conforms
    to `public.url`. The extension's code does handle `fileURL` items and marks `.xdc` as webxdc. So
    *download, then share from Files* might work. ❓
  - Same question for Safari's Web Share with a `File`: what type identifiers does Safari attach?
    The test report logs what happens.
- Installed (home screen) PWAs on iOS have had trouble with file downloads in the past. ❓ Test
  “Get” both in Safari and in the installed PWA.

## Device test results

### iOS 18.7, Safari (not installed as PWA), 2026-12-10

- `navigator.share` and `navigator.canShare` exist. `canShare` says **yes** for a `.xdc` file with
  `application/webxdc+zip`, `application/octet-stream` and `application/zip`, and for a `.zip`.
  So Safari has no file type allowlist in the way; the open question is only whether Delta Chat
  shows up in the share sheet. ✅
- Tapping **Get** (plain link to `md-docs.xdc`) downloads the file but **does not open Delta Chat**.
  ✅ Matches the source reading: Delta Chat registers no document type for `.xdc` on iOS.
- Delta Chat **does show up, but only sometimes**, in both the "Open in" sheet and the share sheet.
  Not yet known which payload makes it appear. Likely factors:
  - the share extension only activates when *every* attachment conforms to image, audio, movie,
    plain text or URL. A shared file usually only qualifies if iOS also attaches a
    `public.file-url` (from the Files app) or the share is just a URL;
  - when it appears for a URL share, Delta Chat would send a **link**, not the app. When it
    receives a file URL ending in `.xdc`, its code marks it as a webxdc app;
  - the MIME type Safari uses to pick the type identifier for a Web Share `File`.
  The store's **Share lab** (in the test report box) now shares the same app as a `File` with
  three MIME types, with a title, and as a plain URL, and logs each result.
- Still to test: the Share lab variants (does Delta Chat appear, and does the app arrive as a
  working mini app?), sharing the downloaded file from the Files app, the installed PWA, and the
  App Picker URL path.

## 3. Desktop

Delta Chat Desktop opens `.xdc` files, and dragging one from a file manager into a chat
mostly works (not in the Flatpak build, which has a bug there). The store's “Get” link
just downloads the file.

**Desktop app picker** (deltachat-desktop `83310b2`, `packages/frontend/src/components/AppPicker/index.tsx`) ✅
- The URL can be changed: *Settings → Advanced → (experimental) App Picker URL*
  (`appStoreBaseUrl`, default `https://apps.testrun.org/`). A trailing slash is added if missing.
- Unlike mobile, it doesn't show a web page. It fetches **`<url>/xdcget-lock.json`** through the
  core and renders its own native list. So the *same* store URL works for desktop and mobile, as
  long as `xdcget-lock.json` sits next to `index.html`. Our build writes that file.
- **Sorting:** the list is always sorted by `date`, newest first. File order is ignored.
  Editor's picks can only be pinned to the top by giving them newer dates.
  Search re-orders by relevance (author, name prefix, name, short description).
- **Categories:** only the tabs *home* (everything), *tool* and *game*. Other categories only
  show under home. Our build maps everything except games to `tool`.
- **Icons are always loaded from the default store** (`apps.testrun.org/<icon_relname>`), never
  from the custom URL, so our apps show a placeholder image instead of their icon. This is a
  deliberate upstream choice (code comment: "we don't expect the custom store to host icons"),
  not a bug in our store; confirmed on a real desktop on 2026-12-12. There is no workaround on
  our side, because the host is fixed in the code. Needs an upstream change: load
  `<store url>/<icon_relname>` first and fall back to the default store. No upstream issue
  existed as of 2026-12-12.
- **Subtitle:** `short_description` from the file is ignored. Desktop takes the first line of
  `description` as the subtitle and shows the rest as the description. Our build therefore puts
  the tagline on the first line.
- **Download:** for a custom store it downloads `url` from the list entry through the core and
  saves it as `cache_relname`, then attaches it to the chat.
- Fields it reads: `app_id, tag_name, url, date, description, short_description?,
  source_code_url (must be a valid URL, the author is taken from its path), name, category,
  cache_relname, size, icon_relname`.

Upstream ideas for desktop: respect the list order (or a `featured`/`rank` field), and load icons
from the configured store.

## What would make one-tap install from the open web possible (upstream ideas)

- **Android:** an `ACTION_VIEW` intent filter for `application/webxdc+zip` and `*.xdc` that opens
  a “send to which chat?” picker. Then a plain download plus tapping the notification would work.
- **iOS:** declare an exported UTType for `.xdc` (conforming to `public.zip-archive`), add
  `CFBundleDocumentTypes` for it, handle file URLs in `SceneDelegate`, and add the UTType to the share
  extension's activation rule.
- **Both:** a deep link like `https://i.delta.chat/…` or `chat.delta.deeplink://` that takes an
  `.xdc` URL to download, e.g. `…?xdc=https://store.example/apps/chess.xdc`. That would give real
  one-tap install from any web page or PWA. Needs care: show what is being installed and from where.

## Test checklist for a real device

For each of Android and iOS, on the deployed store:

1. Open in the browser. Copy the report: does `canShare` say yes for any type?
2. Tap **Share…** on “Grocery Board”. Is Delta Chat in the sheet? Does it arrive as a mini app?
3. Tap **Get**. Where does the file go? Can you share it from there to Delta Chat?
4. Install as PWA (Chrome install button / iOS “Add to Home Screen”) and repeat 2 and 3.
5. In Delta Chat, set *Settings → Advanced → App Picker URL* to the store URL. In a chat open
   attach → Apps, tap **Get**. Does the app get attached? Send it and open it on two devices to check
   that shared state works (MD-Docs also tests realtime).
