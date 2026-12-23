# AGENTS.md — `plugin/` (Extremio: ext.to + Stremio → qBittorrent extension)

- **Do not modify anything in this directory unless the user's current request
  is explicitly about this extension.** Other tasks in this workspace (Sonarr,
  Radarr, qBittorrent, Jellyfin, storage, etc.) must not create, rewrite or
  reformat files here.
- This folder is a git repo and the user's live unpacked Chromium extension
  (loaded via `chrome://extensions`). Read the current file before editing and
  make minimal targeted edits; never re-emit whole files from memory or from
  stale context (e.g. after a session compaction).
- After editing JS, run `node --check <file>`; after editing `manifest.json`,
  validate the JSON. Keep `README.md` / `PLAN.md` in sync only when the change
  warrants it.
- `saved/` and `structure/` hold captured ext.to test pages; both are
  gitignored — leave them alone unless the task is about selectors. `structure/`
  is the main reference set (`movie-list.html`, `movie-detail.html`,
  `series-search.html`, `series-detail.html`, `anime-show.html`,
  `anime-episode-overview.html`, `anime-torrent-detail.html` + `*_files/`).

## Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest; content scripts on `ext.to` and `https://web.stremio.com/*`; version `0.4.0` |
| `background.js` | service worker; qBittorrent Web API + Radarr/Sonarr API v3 + Cinemeta metadata for Stremio; API keys never touch the page |
| `content.js` | ext.to: shadow-DOM button + draggable dialog, magnet extraction, inline buttons, green ✓ hash cache, external ID detection, Radarr/Sonarr add block |
| `stremio.js` | Stremio web: player-href payload decode, torrent-only inline qB buttons, floating panel, shared category config, Radarr/Sonarr add via Cinemeta IDs |
| `options.html` / `options.js` | horizontal qBittorrent/Radarr/Sonarr rows (URL, port, API key, key links), profile/root selects, test buttons |
| `fonts/` | bundled **NV Legible Next** (Regular + Bold WOFF2, Atkinson Hyperlegible Next variant with plain zero) + `OFL.txt` |
| `PLAN.md` | roadmap, design notes, verified selectors, ID sources |
| `saved/`, `structure/` | gitignored captured ext.to pages |

No build step, no dependencies.

## Setup / configuration (full)

- qBittorrent uses its API key only (`qbt_…`, `Authorization: Bearer`); no
  username/password auth is stored. Homelab runs qBittorrent 5.3.1 at
  `http://192.168.68.60:8080`; the WebUI link opens Options → WebUI → API key.
- Radarr (`http://192.168.68.60:7878`, root `/data/movies`) and Sonarr
  (`http://192.168.68.60:8989`, roots `/data/series` and `/data/anime`) use
  `X-Api-Key` sent by `background.js`. Links follow the URL/port fields and
  open Settings → General → Security → API Key.
- Test buttons load live categories (qB) and quality profile / root folder
  dropdowns (Radarr/Sonarr). Defaults: search after add **off**, all seasons
  monitored; anime TV → Sonarr `anime` type + `/data/anime`; anime movies →
  Radarr `/data/movies`.
- Optional qBittorrent setting: add torrents paused/stopped.
- Keys live in `chrome.storage.local` (plain text, personal unpacked
  extension); only the background worker reads them. `publicSettings` exposes
  booleans only (`hasApiKey`, `radarrConfigured`, `sonarrConfigured`,
  `searchAfterAdd`).

## Behaviour notes

- Inline **⇩ qB** buttons: small on list rows and related-torrents rows, big
  `⇩ qBittorrent` on the detail main magnet button. Injected `<ext2qb-inline>`
  shadow DOM; `MutationObserver` re-injects after AJAX row swaps. Tracked via
  `data-ext2qb-bound` on the magnet element, `data-ext2qb-id` and
  `data-ext2qb-added` on the host.
- Clicking an inline button opens the dialog with only that torrent; after a
  successful add the inline button turns green ✓ (disabled) and stays green
  via `torrentHashCache` + fresh qB hashes. Dialog list Add buttons reset when
  reopened (blue `.btn.done`).
- Floating button opens the dialog with every item on the page; paste field
  for manual magnets. Dialog is draggable, position stored under
  `panelPosition` in `chrome.storage.local`; double-click header resets.
- Category pre-selection: page hints first (detail `Movies`/`TV` links + anime
  detection; list `?cat=1…8` or row category links; URL `?s=`, `-s<id>/`,
  `-m<id>/`, `SxxEyy`), matched to existing qB category names by aliases
  (`movies`, `series`/`tv`, `anime`, …); otherwise `lastCategory`; else none.
  Manual dropdown choice sticks until URL changes.
- Already-present detection: `qb:hashes` returns hashes from
  `/api/v2/torrents/info` (`hash`, `infohash_v1`, `infohash_v2`). Since ext.to
  exposes no hashes in markup, each visible inline button resolves its magnet
  once via the magnet endpoint (`IntersectionObserver`, 200px margin,
  sequential 120ms) and compares `btih(magnet)` (40-char hex or 32-char base32
  converted via `base32ToHex`). Resolved hashes cached by ext.to torrent id in
  `torrentHashCache` (max 1500, 1s debounced save). 30s failure backoff on
  `qb:hashes`. If key missing or library empty, no magnet lookups are made.
  Caveats: cache writes can be lost within the debounce window; multiple tabs
  last-writer-wins; qB hash list is not cached across pages/tabs.
- Add & monitor: uses page-level scraped IDs only (never arbitrary links),
  looks up exact IMDb ID (TMDB/TVDB fallbacks), rejects if returned ID does
  not match, adds with `monitored: true`, searches only if
  `searchAfterAdd` is enabled, reports duplicates without modifying existing
  items (unmonitored say *not changed*). qB add and *arr add are independent.

## Magnet extraction order

Until something is found:

1. `a[href^="magnet:?"]`
2. `data-magnet` / `data-magnet-uri` / `data-magnet-link`
3. `data-hash` / `data-infohash` (40-char → minimal magnet, `dn` from title)
4. On-demand endpoint fetch (ext.to no longer embeds magnets; buttons carry
   numeric `data-id`):
   - **Detail** — `.download-btn-magnet[data-id]` and related rows
     `.download-btn-magnet-related[data-id]` (small button, same endpoint) →
     `POST /ajax/getTorrentMagnet.php` with `torrent_id`,
     `download_type=magnet`, `timestamp`, `hmac = sha256("<id>|<timestamp>|<window.pageToken>")`,
     `sessid` = CSRF token (`<meta name="csrf-token">` / `window.csrfToken`).
   - **List rows** (movie page, episode page `?s=&e=`, IMDb/browse search) —
     `.search-magnet-btn[data-id]` → `POST /ajax/getSearchMagnet.php` with
     `torrent_id`, `timestamp`,
     `hmac = sha256("<id>|<timestamp>|<window.searchPageToken>")`, `sessid`,
     optional `hash`/`name` button attrs.
   - Both answer `{ "success": true, "url": "magnet:?…" }`.
5. Raw `magnet:?…` in markup (legacy)
6. Dialog paste field

Titles: rows `a.torrent-title-link` or `<b>` in `td.text-left .float-left a`;
detail page `<h1>`. Related rows (`tr` in `.related-torrents-table`) use
`itemTitle()`; related buttons get the small inline button, not the big one.

## Page shapes (verified in `structure/`)

| URL shape | Meaning | Magnet buttons |
|---|---|---|
| `/…-m<id>/` | movie metadata page | `.search-magnet-btn` rows |
| `/…-<numeric id>/` | torrent detail (also season packs, episodes, anime) | `.download-btn-magnet` (main) + `.download-btn-magnet-related` (related table) |
| `/browse/?…&imdb_id=tt…` | IMDb search results | `.search-magnet-btn` rows |
| `/…-s<showId>/` | show page (seasons/episodes) | none — links to `?s=` / `?s=&e=` |
| `/…-s<showId>/?s=2&e=1` | episode overview | `.search-magnet-btn` rows |

## External IDs (verified in all 7 `structure/` pages)

Page-level only; related rows can belong to other titles.

| Page shape | ID source |
|---|---|
| movie metadata `-m<id>/` | `.detail-page-info-list` / `.movie-info` IMDb link |
| movie torrent detail | `.detail-page-info-list` IMDb link + `Movie:` label |
| series/season-pack detail | `.detail-page-info-list` IMDb link + `Original name:`/`Type:` |
| anime show `-s<id>/` + episode overview `?s=&e=` | `.ratingsBlock` IMDb link + TMDB `/tv/<id>/` link, JSON-LD `TVSeries` |
| anime torrent detail | `.detail-page-info-list` IMDb link |
| IMDb search `/browse/?…&imdb_id=tt…` | URL `imdb_id` query; row badge `a[href*="imdb_id=tt"]` |

No TVDB IDs appear in saved pages; TMDB TV only on show/overview. JSON-LD
`Movie` on movie metadata pages; detail pages only breadcrumb JSON-LD.

## Stremio web (`stremio.js`, `structure/stremio-structure/`)

- Stremio web is a React SPA at `https://web.stremio.com/`. Detail routes:
  `#/detail/movie/tt…/tt…` and `#/detail/series/tt…/tt…%3AS%3AE`.
  `stremio.js` watches `hashchange`/`popstate`, a MutationObserver and a
  800 ms fallback interval; route changes reset title/library state.
- Stream rows are `section[aria-label="Streams"] a[href*="/player/"]`
  (fallback: `a.stream-*[href*="/player/"]`). Torrent streams are anchors whose
  player segment is URL-encoded base64 of zlib-compressed JSON:
  `infoHash`, `fileIdx`, `announce`, `name`, `description`,
  `behaviorHints.filename`. Decode with `DecompressionStream("deflate")`
  (fallback `deflate-raw`), trying URL-safe base64, literal `/` in base64,
  and double-encoded segments; fall back to the matching stream anchor or
  last clicked stream link. YouTube trailer payloads have `ytId` and no
  `infoHash`; only 40-hex `infoHash` streams get buttons (torrents only).
- Magnet is built locally from `infoHash`, `announce` trackers, and `dn` =
  torrent name shown in Stremio: first non-empty line of `description` (before
  the seeder/size line), falling back to `behaviorHints.filename` (media
  extension stripped). When adding, the current movie/series title from
  Cinemeta (or DOM) is prepended as `Title - torrent name` unless the torrent
  name already contains that title (case/punctuation-insensitive); pasted
  magnets are left unchanged. This keeps a readable title in qBittorrent when
  the stream name is generic (e.g. `Polskie filmy 44`) or metadata is slow.
- Inline button is an absolutely positioned shadow-DOM custom element inside
  the row anchor (`anchor.style` gets `position:relative` and extra
  `padding-right`). It stops pointer/keyboard/click propagation so Stremio
  does not navigate to `#/player/...`. Green ✓ uses the same `qb:hashes`
  lookup; no per-stream network request.
- Category logic is identical to ext.to (`lastCategory` storage key,
  `CATEGORY_ALIASES` for `movies`/`series`/`anime`). Anime series and anime
  movies are detected automatically through Cinemeta (`genre` Animation +
  `country` Japan); no manual checkbox. For series, the selected category
  decides the Sonarr target: `anime` -> Sonarr `anime` +
  `sonarrAnimeRootFolder`, `series` -> standard series +
  `sonarrSeriesRootFolder`; otherwise metadata detection applies. Anime movies
  stay Radarr `/data/movies`.
- Cinemeta lookup goes through `background.js` message `stremio:meta`
  (`mediaType`, `id`) → `https://v3-cinemeta.strem.io/meta/{type}/{imdb}.json`,
  returns `imdbId`, `tvdbId`, `tmdbId`, `name`, `year`, `genres`,
  `countries`, `type`; cached in worker memory 6 h. `arr:add` is reused
  unchanged (monitored, lookup ID confirmation, search off unless configured).
- Debug hook in isolated world: `__stremio2qb.dump()`, `__stremio2qb.scan()`,
  `__stremio2qb.route()`, `__ext2qb` remains the ext.to hook.
- Player view (`#/player/<encoded>/...`): the floating button is hidden, and a
  `stremio2qb-player` shadow-DOM **qB** button is inserted into Stremio's
  `[class*="control-bar-buttons-menu-container-"]` before its first native
  child (the PiP button when supported). It copies the existing
  `inline-button-*` class so Stremio's control-bar CSS/responsive menu keeps it
  visible. Clicking decodes the current player payload and opens the panel with
  the playing torrent; non-torrent streams open the panel with paste fallback.
  Trailing player route segments (`/type/id/videoId`) are parsed as the title
  route, so the same Radarr/Sonarr add block as ext.to appears in the player
  popup too. The popup layout/styles match the ext.to dialog.

## Debug hook

`ext.to` is behind Cloudflare and cannot be fetched from the dev machine.

- **No console**: dialog → **Copy page info (for debugging)** copies JSON (or
  dumps into magnet textarea if clipboard blocked).
- **Console** (isolated world only): DevTools → console context dropdown →
  **Extremio — ext.to + Stremio → qBittorrent** → `__ext2qb.dump()` (ext.to)
  or `__stremio2qb.dump()` (Stremio); e.g. `await __ext2qb.magnet(<id>)`,
  `__ext2qb.libraryHint()`. Debug dump includes `qbHashes` (count) and
  `hashCacheSize` (ext.to).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "qBittorrent HTTP 403" | Wrong URL/port or missing API key — use section WebUI link |
| "qBittorrent API key is not set" | Paste key from Options → WebUI → API key |
| "Radarr/Sonarr rejected the API key (HTTP 401)" | Section link → Settings → General → Security → API Key |
| "Choose a Radarr/Sonarr quality profile/root folder" | Test Radarr/Sonarr, pick profile/roots, Save |
| "lookup ID mismatch" / "no confirmed ID" | Page ID did not match lookup; nothing added |
| Categories list empty | qB has no categories; `movies`, `series`, `anime` should exist |
| No magnet found | JS-generated magnet; use paste field, then `__ext2qb.dump()` |
| Button missing | Tab not `ext.to`, or extension reloaded — refresh tab |
| `ext2qb` undefined in console | Wrong console context; reload tab after extension reload; check `chrome://extensions` Errors |

## Limits

- Keys in `chrome.storage.local` plain text; don't publish with keys baked in.
- Broad host permissions (`http://*/*`, `https://*/*`) for arbitrary LAN URLs.
- Only existing qB categories are listed; none created.
- No *arr add on bare title guess; existing items never modified.
- Sonarr per-season monitoring not implemented (`monitor: all`).
- Generic multi-title list pages without page-level ID are not offered for
  *arr add.
- No Cloudflare bypass; runs inside the authorized browser session.
- Live qB / *arr add testing requires the extension reloaded in Chrome with API
  keys entered.
