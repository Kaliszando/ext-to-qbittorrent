# EXT.to → qBittorrent (Chromium extension)

Unpacked Manifest V3 extension: sends magnets from `ext.to` straight into the
homelab qBittorrent with a category selector.

Status: **milestones 1–6** (plan, qBittorrent transport, button on the page,
category pre-selection from page info, inline qB buttons beside every magnet
button with green ✓ for torrents already in qBittorrent, Sonarr/Radarr lookup +
add/monitor using scraped IMDb/TMDB IDs).
Selectors, magnet endpoints and external ID locations verified against 7 saved
ext.to pages. Live Sonarr/Radarr testing needs API keys entered in settings.
Later milestones: `PLAN.md`.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest; content script only on `ext.to` |
| `background.js` | service worker; qBittorrent Web API + Radarr/Sonarr API v3, API keys never touch the page |
| `content.js` | shadow-DOM button + draggable dialog, magnet extraction, external ID detection, Radarr/Sonarr add block |
| `options.html` / `options.js` | horizontal qBittorrent/Radarr/Sonarr sections (URL, port, API key, key links), profile/root selects, test buttons |
| `fonts/` | bundled **NV Legible Next** (Regular + Bold WOFF2, Atkinson Hyperlegible Next variant with plain zero) + `OFL.txt` license |
| `PLAN.md` | roadmap and design notes |

No build step, no dependencies.

## Install

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** →
   select this `plugin/` folder.
2. The settings page opens on first install (also via the toolbar icon or the
   ⚙ button in the page dialog).

## Configure

1. **Create an API key in qBittorrent** (5.2+; the server runs 5.3.1):
   Options → WebUI → *API key* → generate, copy it.
   There is currently **no API key configured** on `homelab`, and no localhost
   auth bypass, so this step is required.
2. **qBittorrent section** in settings:
   - WebUI URL: `http://192.168.68.60`, Port: `8080` (same row as the API key)
   - API key: `qbt_…` — the **Open qBittorrent WebUI** link in that section
     opens the WebUI (Options → WebUI → API key)
   - Optional: *Add torrents stopped/paused* (extra row below)
   - **Test qBittorrent** → shows the qBittorrent version and live categories.
3. **Radarr / Sonarr sections** (for Add & monitor) on `homelab`:
   - Each row has URL, Port and API key on one line; the link in the section
     opens the service's Settings → General page (Security → API Key) and
     follows the URL/port fields as you edit them.
   - Radarr: URL `http://192.168.68.60`, Port `7878`, key from Radarr →
     Settings → General → Security → API Key.
   - Sonarr: URL `http://192.168.68.60`, Port `8989`, key from Sonarr →
     Settings → General → Security → API Key.
   - Press **Test Radarr** / **Test Sonarr** to load the quality profile and
     root folder dropdowns in the extra row. Defaults expect roots
     `/data/movies` (Radarr), `/data/series` and `/data/anime` (Sonarr).
   - *Search immediately after adding* stays **off** unless checked.
4. Press **Save**.

qBittorrent uses its API key only (no username/password auth is stored).
Radarr and Sonarr use their API keys (sent as `X-Api-Key` by `background.js`).

## Use

- Open any `ext.to` page. Every torrent has a blue **⇩ qB** button right next
  to its magnet button:
  - on list rows (movie page, episode overview, IMDb/browse results) it sits
    right after the ⬇ magnet icon;
  - on a torrent detail page it sits beside the main magnet button
    (`⇩ qBittorrent`).
- Clicking a **⇩ qB** button opens the dialog with **only that torrent** and a
  category dropdown; pick a category if needed and press **Add**.
- If qBittorrent responds with HTTP 409 (torrent already added), the dialog
  treats it as success and shows **Already in qBittorrent**.
- Inline **⇩ qB** buttons turn into a green **✓** when the torrent is already
  in qBittorrent. The extension compares against the qBittorrent torrent list
  (`/api/v2/torrents/info`); because ext.to does not expose infohashes, each
  visible button resolves its magnet once and the hash is cached in
  `chrome.storage.local` (`torrentHashCache`) so revisits are instant.
- The category is pre-selected from page info when possible:
  - detail pages: `Movies` / `TV` category links (plus anime detection from
    `Animation` genre + Japanese language/country/title);
  - list pages: `?cat=1…8` URL parameter or row category links;
  - show/episode URLs (`?s=`, `-s<id>/`), movie pages (`-m<id>/`) and `SxxEyy`
    titles as fallbacks.
  Detected kind is matched to existing qBittorrent category names using common
  aliases (`movies`, `series`/`tv`, `anime`, ...). If no existing category
  matches, the last used category is used (or none).
- The blue **⇩ qBittorrent** floating button bottom-right opens the dialog with
  every item on the page — useful on pages without magnet buttons and for the
  manual paste field (*"Magnet not detected? Paste it"*).
- The dialog can be dragged by its header; its position is remembered in
  `chrome.storage.local` across close/reopen and reloads. Double-click the
  header to reset it to the bottom-right corner.
- **Add & monitor in Radarr/Sonarr**: when the page exposes a page-level
  external ID, the dialog shows the detected target (movie → Radarr; series →
  Sonarr; anime TV → Sonarr `anime` type and the anime root; anime movie →
  Radarr) with the title/year and IDs. Pressing **Add & monitor in …**:
  - looks up the exact scraped IMDb ID (TMDB/TVDB fallbacks), rejects the add
    if the returned ID does not match, and does not guess;
  - adds with `monitored: true` and no automatic search unless
    *Search immediately after adding* is enabled in settings;
  - reports **Already in Radarr/Sonarr** on duplicates without changing an
    existing item (unmonitored items say *not changed*).
  - qBittorrent add and *arr add are independent; a failed *arr add never
    hides or undoes a successful qB add.

### External IDs used for Add & monitor

Checked against all 7 saved pages (page-level only; related rows on detail
pages can belong to other titles):

| Page shape | ID source |
|---|---|
| movie metadata `-m<id>/` | `.detail-page-info-list` / `.movie-info` IMDb link |
| movie torrent detail | `.detail-page-info-list` IMDb link + `Movie:` label |
| series/season-pack detail | `.detail-page-info-list` IMDb link + `Original name:`/`Type:` |
| anime show `-s<id>/` and episode overview `?s=&e=` | `.ratingsBlock` IMDb link + TMDB `/tv/<id>/` link, JSON-LD `TVSeries` |
| anime torrent detail | `.detail-page-info-list` IMDb link |
| IMDb search `/browse/?…&imdb_id=tt…` | URL `imdb_id` query (page kind from row category links) |

## Font

All extension UI (dialog, floating button, inline `⇩ qB` buttons, settings
page) uses **NV Legible Next** (Nico Verbruggen's renamed variant of Atkinson
Hyperlegible Next), an open-source (SIL OFL 1.1) sans-serif typeface with
uniform stroke weight designed for readability. The bundled copy has the
original slashed zero replaced with a plain zero so `0` has no line through
it. The WOFF2 files are bundled in `fonts/`; nothing is loaded from the
network.

## How detection works

In order, until something is found:

1. `a[href^="magnet:?"]`
2. `data-magnet` / `data-magnet-uri` / `data-magnet-link` attributes
3. `data-hash` / `data-infohash` (40-char info hash → minimal magnet, `dn` from
   the nearest title)
4. **on-demand magnet fetch** — since late 2025 ext.to no longer puts magnets in
   the HTML; buttons carry the numeric torrent id and the magnet is fetched when
   you press **Add** (see `main.min.js` + inline scripts in the saved pages):
   - **Detail page** — `.download-btn-magnet[data-id]` (and the related-torrent
     rows `.download-btn-magnet-related[data-id]`) →
     `POST /ajax/getTorrentMagnet.php` with `torrent_id`, `download_type=magnet`,
     `timestamp`, `hmac = sha256("<id>|<timestamp>|<window.pageToken>")`,
     `sessid` = CSRF token. (URL fallback: `-<id>/` at the end of the page URL.)
   - **List rows** (movie page, episode page `?s=&e=`, IMDb/browse search
     results) — `.search-magnet-btn[data-id]` →
     `POST /ajax/getSearchMagnet.php` with `torrent_id`, `timestamp`,
     `hmac = sha256("<id>|<timestamp>|<window.searchPageToken>")`, `sessid`,
     plus the optional `hash`/`name` button attributes.
   - CSRF token is `<meta name="csrf-token">` (also `window.csrfToken`).
   - Both answer `{ "success": true, "url": "magnet:?…" }`.
5. a raw `magnet:?…` string in the markup (legacy)
6. the paste field in the dialog (always available)

Titles: on rows, `a.torrent-title-link` (or the `<b>` title link in
`td.text-left .float-left a`); on a detail page `<h1>`.

Page URL shapes (all verified from saved pages):

| URL | Meaning | Magnet buttons |
|---|---|---|
| `/avengers-doomsday-m211020/` | movie metadata page (title, releases) | `.search-magnet-btn` rows |
| `/trailer-park-boys-season-06-22950729/` | torrent detail page (also packs) | `.download-btn-magnet` |
| `/browse/?…&imdb_id=tt0290988` | IMDb search results (50 rows) | `.search-magnet-btn` rows |
| `/frieren-beyond-journey-s-end-s38294/` | **show page** (seasons/episodes list) | none — links to `?s=` / `?s=&e=` |
| `/frieren-beyond-journey-s-end-s38294/?s=2&e=1` | **episode page** (episode's torrents) | `.search-magnet-btn` rows |

Anime pages use the same shapes: a show page is `-s<showId>/`
(`/frieren-beyond-journey-s-end-s38294/`) with season/episode links
(`?s=1`, `?s=2`, `?s=2&e=1`) and IMDb/TMDB links
(`imdb.com/title/tt22248376/`, `themoviedb.org/tv/209867/`); an episode
overview (`?s=2&e=1`) is list-style with `.search-magnet-btn` rows.

## Debug hook

`ext.to` is behind Cloudflare and cannot be fetched from the dev machine. Two
ways to capture what the content script sees:

**No console needed** — open the dialog and press **Copy page info (for
debugging)**. The JSON lands on the clipboard (if the clipboard is blocked, it
is dumped into the magnet textarea instead).

**In the console** — the hook only exists in the extension's isolated world:

1. Open DevTools on the ext.to tab.
2. In the **console context dropdown** (top-left of the Console panel) pick
   **EXT.to → qBittorrent**, *not* `top`.
3. Run either spelling:

```js
__ext2qb.dump()            // page + items + tokens + category kind + libraryHint
await __ext2qb.magnet(24117124)  // fetch one magnet by torrent id
__ext2qb.libraryHint()     // detected movie/series target + external IDs
ext2qb.dump()              // same object, no leading underscores
```

If it is `undefined` even in that context, the content script did not run:
reload the tab after loading/reloading the extension, check
`chrome://extensions` → *Errors*, and confirm the tab URL actually matches
`ext.to` (the manifest only matches `ext.to` and `*.ext.to`).

Paste the result into the next planning round to build the exact page adapters
(milestones 4, 5, 8).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "qBittorrent HTTP 403" | Wrong URL/port, or API key missing — use the section's WebUI link |
| "qBittorrent API key is not set" | Paste the key from Options → WebUI → API key |
| "Radarr/Sonarr rejected the API key (HTTP 401)" | Open the section link → Settings → General → Security → API Key |
| "Choose a Radarr/Sonarr quality profile/root folder" | Use Test Radarr/Sonarr, pick profile/roots, Save |
| "lookup ID mismatch" / "no confirmed ID" | Page ID did not match lookup; nothing was added |
| Categories list empty | qBittorrent has no categories; `movies`, `series`, `anime` should exist |
| No magnet found | JS-generated magnet; use the paste field, then send `__ext2qb.dump()` |
| Button missing | Page is not `ext.to`, or the extension was reloaded — refresh the tab |

## Limits

- Credentials/API keys live in `chrome.storage.local`, in plain text. It is a
  personal, unpacked extension — do not publish it with keys baked in. Keys are
  only read by the background service worker.
- Broad host permissions (`http://*/*`, `https://*/*`) so the WebUI URL can be
  any LAN address.
- Only existing qBittorrent categories are listed; none are created.
- Radarr/Sonarr adds require a matching lookup result; no title is added on a
  bare title guess. Existing library items are not modified; monitored and
  search options are defaults on add (`monitored: true`, search off).
- Sonarr per-specific-season monitoring is not implemented yet; added series
  use `monitor: all`. Generic list pages with multiple titles and no page-level
  ID are not offered for *arr add (milestone 8 adapters).
- No Cloudflare bypass — the extension runs inside the already-authorized
  browser session.
