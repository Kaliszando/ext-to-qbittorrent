# Extremio — ext.to + Stremio → qBittorrent — plan

## Goal

A small Chromium (Manifest V3) extension for `ext.to` and Stremio web that:

1. sends a torrent magnet directly to qBittorrent,
2. lets the user choose the qBittorrent category before sending,
3. later pre-selects that category from the ext.to page,
4. later notifies Sonarr/Radarr with the correct external ID so the title can be added and monitored,
5. works on single-torrent pages, season pages and anime-movie pages (their markup may differ).

## Milestones

| # | Milestone | Status |
|---|---|---|
| 1 | Plan + project skeleton | done |
| 2 | Send magnet to qBittorrent with category selector | done |
| 3 | Floating button on a single torrent page | done (markup verified against saved pages) |
| 4 | Category pre-selection from page metadata | done (`detectCategoryKind()` / `detectCategoryHint()`) |
| 5 | Per-item buttons next to every magnet button | done for detail + list rows (show pages have no magnet buttons) |
| 6 | Sonarr/Radarr lookup + add/monitor | done (lookup ID confirmation, monitored add, search off by default) |
| 7 | Import integration so *arr picks up the qBittorrent download | planned |
| 8 | Page adapters for normal TV, anime TV, anime movies | planned |

## Findings (2026-12-19)

- qBittorrent on `homelab` is **v5.3.1** → stateless API keys (`qbt_…`,
  `Authorization: Bearer`) are available and are the supported path.
  No API key exists yet and localhost auth bypass is off, so the user must
  create one (Options → WebUI → API key).
- qBittorrent 5.0 renamed `/api/v2/torrents/add`'s `paused` to `stopped`;
  both are sent when "start paused" is enabled.
- Username/password auth and the default-category setting were removed; the
  extension is API-key-only and falls back to the last used category (or none).
- `ext.to` returns **403 (Cloudflare)** to non-browser clients, so the markup
  cannot be inspected here. Extraction is therefore layered heuristics
  (hrefs → `data-*` → info-hash → raw markup) with a manual paste fallback, and
  `__ext2qb.dump()` in the page console to capture the real DOM.
- Season pages and anime-movie pages must not be inferred from the category
  name alone: milestone 6 decides Radarr vs Sonarr from page type + external ID,
  and milestone 8 adds per-page adapters. A season page can contain a season
  pack *and* episode rows; per-row buttons must not collapse them into one.

## Findings (2026-12-19, magnet endpoint)

ext.to removed magnets from the HTML in Oct 2025 (confirmed by its JS-era
redesign reports and three independent 2026 integrations: MediaFusion's
`ext_to.py` spider, Kaos599/Maglev `ext.ts`, Nezreka/SoulSync
`extto_scrape_probe.py`). The flow now:

- Detail page exposes the numeric torrent id on the magnet button:
  `.download-btn-magnet[data-id]` (MediaFusion), `a.detail-magnet-link[data-id]`
  (Maglev), `#show-hash-btn` (TorBox userscript). The URL ends in `-<id>/` too.
- Tokens: `window.pageToken` (32 hex, inline script) and `window.csrfToken`
  (inline script) or `<meta name="csrf-token">` (Maglev reads the meta tag).
- `POST /ajax/getTorrentMagnet.php` (x-www-form-urlencoded, `X-Requested-With:
  XMLHttpRequest`, `Referer` = detail URL): `torrent_id`, `download_type=magnet`,
  `timestamp` (epoch seconds), `hmac = sha256("<id>|<timestamp>|<pageToken>")`,
  `sessid` = CSRF token. Returns `{ "url": "magnet:?…" }` (or `hash`).
- Implemented in `content.js` (`fetchMagnetById`): same-origin `fetch` from the
  content script carries the ext.to session cookies; magnets are resolved when
  **Add** is pressed, not at scan time.

Other verified markup (useful for milestones 4/5/6/8):

- Browse/search rows: `table.table-striped.table-hover tbody tr`, title link
  `a.torrent-title-link` (contains `b`), detail link `/{slug}-{id}/`, size in
  `td.nowrap-td .add-block-wrapper`, seeders `span.text-success`, optional
  `a[href*="imdb_id=tt…"]`. Categories: `?cat=` 1 movies, 2 tv, 3 music,
  4 games, 5 apps, 6 books, 7 anime, 8 other.
- Detail page: `#torrent_files table tr` file list, poster
  `.detail-torrent-poster*`, uploader `a.simple-user[href*="/user/"]`,
  timestamps in `span[title]`.
- `/{slug}-m{id}/` is a movie metadata page (lists releases); `/{slug}-{id}/`
  with a numeric id is a torrent detail page — including packs such as
  "Trailer Park Boys Season 1-12 + Movies + Spinoffs" (`…-9388344/`), which is
  *not* a TV show/season page.

## Findings (2026-12-19, saved pages — `structure/`)

Seven real ext.to pages (`movie-list.html`, `movie-detail.html`, `series-search.html`,
`series-detail.html`, `anime-show.html`, `anime-episode-overview.html`,
`anime-torrent-detail.html` + `movie-list_files/main.min.js`) were inspected:

- **Torrent detail page** (`…-<numeric id>/`, e.g. `movie-detail.html`,
  `series-detail.html`, `anime-torrent-detail.html`, packs): one
  `a.btn.btn-primary.detail-magnet-link.download-btn-magnet[data-id]`; has
  `window.pageToken` and `<meta name="csrf-token">`, no `searchPageToken`.
  `main.min.js` handler `handleTorrentDownload(btn, 'magnet')` sends exactly
  `torrent_id`, `download_type: "magnet"`, `timestamp`, `hmac`, `sessid` to
  `/ajax/getTorrentMagnet.php`. Related rows use
  `.download-btn-magnet-related[data-id]` (links to other detail pages; the
  same `getTorrentMagnet.php` handler is bound to them, so they are supported
  as small inline `⇩ qB` buttons in the related-torrents table).
- **List rows** (movie metadata page, episode overview
  `?s=<season>&e=<episode>`, IMDb search `/browse/?…&imdb_id=tt…`) use
  `a.dwn-btn.search-magnet-btn[data-id]`; the page has `window.searchPageToken`
  (no `pageToken`) and the inline / `advanced-search-list.js` handler
  `handleSearchMagnetDownload(btn)` posts `torrent_id`, `hash`, `name`,
  `timestamp`, `hmac` (same sha256 format with `searchPageToken`), `sessid` to
  `/ajax/getSearchMagnet.php`. Counts in the saves: movie page 25 rows, IMDb
  search 50 rows, episode overview 12 rows.
- **Show pages** (`…-s<showId>/`, e.g. `anime-show.html`): no magnet buttons at all,
  only season links `?s=1`/`?s=2` and episode links `?s=2&e=1`. Adding a
  show/episode requires visiting the episode page (or future per-element
  buttons, milestone 5/8).
- Row title markup: `a.torrent-title-link` containing `<b>` on the movie/IMDb
  pages; `td.text-left .float-left a > b` on episode-overview rows. Both matched
  by `itemTitle()`.
- `getSearchMagnet.php` response uses `{ success, url }` like the detail
  endpoint (confirmed in both handler bodies).

## Architecture

```
ext.to page                         Stremio web page
  └─ content.js                       └─ stremio.js
       │                                    │
       └──────────┬─────────────────────────┘
                  │ chrome.runtime.sendMessage()
                  ▼
             background.js (service worker)
               ├─ reads settings from chrome.storage.local (shared)
               ├─ qBittorrent Web API v2
               ├─ Radarr / Sonarr API v3 (same profiles + root folders)
               └─ Cinemeta metadata (stremio:meta)
  options.html / options.js (shared settings, connection tests)
```

No build step, no external libraries. Load the folder unpacked in Chrome.

## Stremio web support (implemented)

- Added `stremio.js` content script for `https://web.stremio.com/*` in the
  same extension, so qB/Radarr/Sonarr settings and category storage are shared.
- Detail routes identify type/title/video: `#/detail/movie/tt…/tt…` and
  `#/detail/series/tt…/tt…%3AS%3AE`.
- Torrent rows under `section[aria-label="Streams"]` encode a zlib+base64 JSON
  stream object in their `#/player/...` href. Decoded `infoHash`, `announce`,
  `description`, `behaviorHints.filename`, `fileIdx`; only streams with a
  40-hex `infoHash` get a button (torrents only; YouTube/HTTP/debrid ignored).
- Magnet `dn` uses the torrent name displayed in Stremio (description first
  line, then filename without media extension) and prepends the Cinemeta
  movie/series title when it is missing from that name (`Title - torrent
  name`), so qBittorrent does not show only generic names like
  `Polskie filmy 44`.
- Category preselection uses the same aliases and `lastCategory` key; anime
  metadata from Cinemeta (Animation + country Japan) maps to qB category
  `anime` and Sonarr `seriesType: anime` + configured anime root, with no
  manual checkbox. For series the selected category picks the folder/type:
  `series` -> series root, `anime` -> anime root. Anime movies stay in Radarr
  `/data/movies`; ordinary series use `/data/series`.
- Reuses existing `arr:add` (monitored, ID confirmation, search-after-add off)
  and `qb:*` messages. Floating panel supports stream list + manual magnet.
- In the Stremio player view the floating button is hidden; a matching **qB**
  control-bar button sits left of picture-in-picture (inside Stremio's own
  control bar) and opens the panel for the playing torrent. The player route's
  trailing title segments are parsed so Radarr/Sonarr add is available there
  too; the popup shares the ext.to layout/styles.

Milestones: (Stremio 1 scaffold/route/decode, 2 inline qB + categories, 3
Radarr/Sonarr via Cinemeta + automatic anime folder, 4 docs/tests) — implemented
in version `0.4.0`; live browser/qB/Arr checks still need extension reload + keys.

## qBittorrent transport

qBittorrent 5.2+ supports stateless API keys (`qbt_…`) via
`Authorization: Bearer <key>`; the running server is 5.3.1. This is the only
auth method (username/password fallback was removed). Base URL and port are
stored separately in settings for qBittorrent, Radarr and Sonarr.

Endpoints used:

- `GET  /api/v2/app/version` — connection test
- `GET  /api/v2/torrents/categories` — category selector
- `POST /api/v2/torrents/add` — add magnet (`urls`, `category`, `stopped`)

## Page model

ext.to cannot be inspected automatically from this environment (Cloudflare
returns 403 to non-browser clients), so the first version uses heuristics and
an adapter boundary:

- **Single torrent page** — one magnet in the DOM; the button opens the dialog
  with that magnet, a category selector and an Add button.
- **Browse/list page** — many magnets; the same button opens the dialog listing
  all of them (each with its own Add button). Inline per-row buttons are
  milestone 5.
- **Season page** — season pack plus individual episodes; all magnets are listed
  separately so the pack is never merged with episodes. Milestone 5/8 add
  inline buttons.
- **Anime movie page** — movie-shaped metadata but anime category; milestone 6
  decides Radarr vs Sonarr from the page type/ID, not only the category name.

Magnet sources checked, in order:

1. `a[href^="magnet:?"]`
2. `data-magnet` / `data-magnet-uri` / `data-magnet-link` attributes
3. `data-hash` / `data-infohash` attributes, converted to a minimal magnet
4. `magnet:` strings in the page markup/JSON (fallback)
5. manual paste field in the dialog (always available)

If ext.to generates the magnet only after a click, the content script will need
a MAIN-world hook or a page-specific click flow; that is a follow-up once we
have a real page dump (`__ext2qb.dump()`).


## Category pre-selection (milestone 4) — implemented

`detectCategoryKind()` in `content.js` returns `movies | series | anime | music |
games | apps | books | other` (or null), priority:

1. explicit `?cat=1…8` / `/movies/` `/tv/` `/anime/` URL,
2. `a.cat-link` in `.detail-torrent-poster-info` (detail pages),
3. `.related-posted` / `.mobile-posted-block` category links on list rows,
4. page shape: `?s=` or `-s<id>/` → series, `-m<id>/` → movies,
   `.movie-info` `Movie:` → movies, `SxxEyy` title → series,
5. anime override: genre `Animation` + `Language: Japanese` / `Country: JP` /
   non-Latin `Original name:` → anime (ext.to files anime under TV/Movies).

`detectCategoryHint()` then maps the kind to an existing qBittorrent category
name via `CATEGORY_ALIASES` (case-insensitive exact match: `movies`/`movie`/
`films`; `series`/`tv`/`tv shows`/`shows`; `anime`/`anime series`; ...). If no
category matches, falls back to the last picked category (or none). A manual
dropdown choice sticks until the URL changes; page hints override the remembered
category on navigation.

## Inline buttons (milestone 5) — implemented

`injectInlineButtons()` inserts an `<ext2qb-inline>` custom element (shadow
root, shared constructed stylesheet, isolated from ext.to CSS):

- list rows: right after `.search-magnet-btn[data-id]` inside `.btn-blocks`
  (`⇩ qB`);
- detail pages: right after `.download-btn-magnet[data-id]` (`⇩ qBittorrent`);
- related-torrents tables on detail pages: right after
  `.download-btn-magnet-related[data-id]` (`⇩ qB`, same `getTorrentMagnet.php`
  endpoint and page token).

Clicking opens the dialog with only that torrent selected (title visible), the
page-hinted category preselected, and an Add button. A `MutationObserver`
re-injects buttons when ext.to replaces rows via AJAX (search/filter/paging).
Show pages (`-s<id>/`) have no magnet buttons, so the floating button + season
links remain the entry point there.

Already-present detection: `background.js` answers `qb:hashes` with the hashes
from `/api/v2/torrents/info`. Each newly injected inline button queues a hash
check; the magnet is fetched once through the normal ext.to endpoint (or read
from `data-hash` when present), the infohash is compared against that set, and
a match turns the button into a green **✓** ("Already in qBittorrent"). Hashes
are cached by ext.to torrent id in `chrome.storage.local` (`torrentHashCache`,
max 1500 entries). If the qBittorrent library is empty or the key is missing,
no magnet lookups are made.

## Sonarr/Radarr (milestone 6) — research + implementation

Implemented in `background.js` (`arr:test`, `arr:add`), `options.html` /
`options.js` (URL/key/profile/root settings + tests), and `content.js`
(`detectLibraryHint()`, dialog "Add & monitor" block, debug dump). Settings
store: `radarrUrl`, `radarrApiKey`, `radarrQualityProfileId`,
`radarrRootFolder`, `sonarrUrl`, `sonarrApiKey`, `sonarrQualityProfileId`,
`sonarrSeriesRootFolder`, `sonarrAnimeRootFolder`, `searchAfterAdd` (default
`false`). API keys are only used by the service worker; content scripts get
boolean `radarrConfigured` / `sonarrConfigured` flags. Live end-to-end test is
pending user-entered keys.

### Server facts (probed 2026-12-19)

- Radarr: `linuxserver/radarr:latest`, version **7.0.3.10918-ls331**
  (`http://192.168.68.60:7878`), API `/api/v3`.
- Sonarr: `linuxserver/sonarr:latest`, version **4.0.20.3014-ls9**
  (`http://192.168.68.60:8989`), API `/api/v3` (v4 uses `seriesType` /
  custom formats; `languageProfileId` is deprecated/read-only).
- Both return `401` on `/api/v3/system/status` without `X-Api-Key`; no keys
  are present in the extension yet. Keys are entered manually in settings
  (Radarr/Sonarr → Settings → General → Security → API Key) and kept only in
  `chrome.storage.local`; the background worker sends `X-Api-Key`.
- Root folders already exist: `/data/movies` (Radarr), `/data/series` and
  `/data/anime` (Sonarr), all mapped to `/mnt/storage/{movies,series,anime}`.
- Chrome Local Network Access applies to `192.168.68.60:7878/8989` exactly
  like qBittorrent; host permissions already cover it.

### External IDs available on ext.to pages (verified in all 7 saved pages)

| Page | Page-level ID source | Value in saved page |
|---|---|---|
| movie metadata `-m<id>/` (`movie-list.html`) | `.detail-page-info-list a[href*="imdb.com/title/tt"]` | `tt21357150` |
| movie torrent detail (`movie-detail.html`) | `.detail-page-info-list a[href*="imdb.com/title/tt"]` | `tt21357150` |
| series/season-pack detail (`series-detail.html`) | `.detail-page-info-list a[href*="imdb.com/title/tt"]` | `tt0290988` |
| anime show `-s<id>/` (`anime-show.html`) | `.ratingsBlock a[href*="imdb.com/title/tt"]` + `a[href*="themoviedb.org/tv/"]` | `tt22248376`, TMDB TV `209867` |
| anime episode overview `?s=&e=` | `.ratingsBlock` links (same as show) | `tt22248376`, TMDB TV `209867` |
| anime torrent detail (`anime-torrent-detail.html`) | `.detail-page-info-list` IMDb link | `tt22248376` |
| IMDb search `/browse/?…&imdb_id=tt…` | URL query `imdb_id=`; each row badge `a[href*="imdb_id=tt"]` | `tt0290988` |

- No TVDB IDs appear in any saved page; TMDB links appear only on show /
  episode-overview pages (TV). IMDb is available on every page shape, so it is
  the primary key; TMDB TV is a secondary key for Sonarr; title + year is the
  last-resort fallback.
- **Do not global-search `imdb_id=` links**: related rows on a detail page can
  point at other titles (`series-detail.html` has a South Park row
  `tt0121955` while the page is Trailer Park Boys `tt0290988`). Extract from
  the page-level containers above; for an inline row button check the closest
  `tr` badge first, then fall back to page-level.
- Anime show/overview pages also carry JSON-LD `TVSeries` (`name`,
  `datePublished`); movie metadata pages carry JSON-LD `Movie` (`name`,
  `datePublished`). Detail pages only have breadcrumb JSON-LD.
- `movie-detail.html` is a torrent detail page; the page URL ends `-<id>/`,
  and the page-level IMDb link is inside `.detail-page-info-list`.

### Routing

| ext.to kind | Target | Root folder | Add fields |
|---|---|---|---|
| `movies` / movie-shaped (incl. anime movie) | Radarr | `/data/movies` | `monitored: true`, `minimumAvailability: "released"` |
| `series` | Sonarr | `/data/series` | `seriesType: "standard"`, `monitored: true`, `seasonFolder: true` |
| `anime` TV | Sonarr | `/data/anime` | `seriesType: "anime"`, `monitored: true`, `seasonFolder: true` |

Anime TV uses Sonarr's `anime` series type and `/data/anime`; anime movies are
Radarr movies (Sonarr has no movie libraries). The page shape (`-m<id>/` /
`.movie-info Movie:` vs `-s<id>/` / `?s=&e=` / `SxxEyy`) decides when the
category is ambiguous; never trust the category name alone.

### API flow (Radarr v7 / Sonarr v4)

Radarr:

1. `GET /api/v3/system/status` — test key/version.
2. `GET /api/v3/movie/lookup/imdb?imdbId=tt…` (or
   `/api/v3/movie/lookup?term=imdb:tt…`) → lookup resource with `tmdbId`,
   `imdbId`, `title`, `year`, `images`. Reject if `imdbId` does not match the
   page ID.
3. Check library: lookup result `id > 0` or `GET /api/v3/movie?tmdbId=<id>`.
   If already present, report "Already in Radarr" (do not duplicate; optionally
   offer to set monitored).
4. `POST /api/v3/movie` — send lookup result merged with
   `qualityProfileId`, `rootFolderPath`, `monitored: true`,
   `minimumAvailability: "released"`,
   `addOptions: { searchForMovie: false }` (opt-in checkbox to search).
   Radarr refetches TMDb metadata server-side using `tmdbId`; `tmdbId` is
   mandatory.
5. Duplicate validator returns HTTP 400 `"This movie has already been added"`
   → treat as already in Radarr.

Sonarr:

1. `GET /api/v3/system/status` — test key/version.
2. `GET /api/v3/series/lookup?term=imdb:tt…` (fallback `tmdb:209867`;
   `tvdb:<id>` also supported) → lookup resource with `tvdbId`, `imdbId`,
   `tmdbId`, `title`, `year`, `seasons`. Reject if returned IDs do not match
   the page ID; if empty, do not guess.
3. Check library: `GET /api/v3/series` (or lookup `id > 0`) matching `tvdbId`.
   Already present → report "Already in Sonarr".
4. `POST /api/v3/series` — send lookup result merged with
   `qualityProfileId`, `rootFolderPath`, `seasonFolder: true`, `monitored: true`,
   `monitorNewItems: "all"`, `seriesType: "anime" | "standard"`,
   `addOptions: { monitor: "all", searchForMissingEpisodes: false,
   searchForCutoffUnmetEpisodes: false }`. `tvdbId` is mandatory (resolve it
   from the lookup; do not send `languageProfileId`).
   `searchForMissingEpisodes` / `searchForCutoffUnmetEpisodes` are opt-in.
5. `MonitorTypes` for `addOptions.monitor`: `all`, `future`, `missing`,
   `existing`, `firstSeason`, `lastSeason`, `pilot`, `recent`, `none`. There
   is no "specific season" enum; per-season monitoring would require passing
   a modified `seasons[]` array or `PUT /api/v3/series/{id}` after add. v1
   default: `all` (monitor the whole series); season-pack targeting is a
   follow-up.
6. Duplicate/add errors come back as HTTP 400 validation errors; surface the
   message and treat `"already been added"` as already present.

### Settings / UI design

- Settings page gains a **Sonarr / Radarr** section: URL + API key (manual
  entry) for each, **Test connection**, and dropdowns populated from
  `GET /api/v3/qualityprofile` and `GET /api/v3/rootfolder` (fallbacks:
  `/data/movies`, `/data/series`, `/data/anime`). API keys never leave the
  background worker; only `hasKey` booleans are exposed to the content script.
- Per-service defaults: Radarr quality profile + root folder; Sonarr quality
  profile + series root + anime root + optional "search after add" checkbox
  (default **off**). `minimumAvailability` fixed to `released` (safe default).
- Dialog: after qB add (or as a separate button), show the detected target
  ("Radarr: Avengers: Doomsday (2026) · tt21357150" / "Sonarr: Frieren… ·
  tt22248376") and an **Add & monitor** action. Nothing is sent to Sonarr/
  Radarr if no ID was found or the lookup does not confirm the ID — show
  "No confirmed IMDb/TMDB ID — not added" rather than guessing.
- Flow remains: qBittorrent add is independent of *arr add; a failed arr call
  must not hide/undo a successful qB add.

### Safety rules

- Exact ID lookup only; require returned `imdbId`/`tmdbId`/`tvdbId` to match
  the scraped ID before POST.
- Never auto-search/download by default (`searchFor...: false`); monitored is
  set on add, but no release is grabbed until the user searches or the normal
  monitored schedule runs.
- Pre-check library duplicates; never PUT/modify an existing library item
  silently. If an existing item is unmonitored, report it and only monitor on
  explicit user action.
- No external scraping beyond the current ext.to tab; no API keys in page
  context or logs; `http://*/*` host permission is already present.
- Do not read server `.env` or `config.xml` keys; keys come from the user /
  the settings UI.

## Import integration (milestone 7)

Adding a torrent to qBittorrent is not enough for Sonarr/Radarr to manage it.
Two options will be evaluated:

1. qBittorrent category matching a *arr download-client category, then trigger
   the *arr “DownloadedEpisodesScan” / “DownloadedMoviesScan” command after
   completion (needs completed path mapping), or
2. use the *arr manual-import endpoint with the completed folder.

Option 1 is cleaner but depends on *arr category + remote path mapping being
configured. This will be designed after the add/monitor flow works.

## Security / limits

- Credentials stay in `chrome.storage.local`; nothing is sent anywhere except
  the configured qBittorrent/Sonarr/Radarr URLs.
- Broad host permissions are used so the user can point at any LAN URL; this is
  an unpacked personal extension, not a Web Store package.
- No automatic qBittorrent category creation; only existing categories are
  listed. (Can be added later.)
- No scraping bypass of Cloudflare; the extension runs inside the user's
  already-authorized browser session.

## Test checklist

Needs a live browser + a qBittorrent API key (none exists on the server yet).

- [ ] Extension loads without manifest errors (`chrome://extensions`).
- [ ] Options page saves URL + API key; “Test connection” returns qBittorrent
      version and categories.
- [ ] Single ext.to torrent page shows the floating button.
- [ ] Dialog lists categories and adds the magnet.
- [ ] Torrent appears in qBittorrent with the chosen category.
- [ ] Duplicate/invalid magnet shows a readable error.
- [ ] Reloading the page keeps the last-used category selected.
- [ ] `__ext2qb.dump()` output captured from a detail, a season and an
      anime-movie page (input for milestones 4, 5, 8).

