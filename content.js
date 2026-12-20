/* EXT.to → qBittorrent — content script.
 *
 * Milestones 1–6:
 *   - floating button on every ext.to page
 *   - inline qB button next to every magnet button (list rows + detail page)
 *   - dialog with a live qBittorrent category selector
 *   - pre-selects the category from page info (cat links, URL, genre/language)
 *   - sends the magnet to qBittorrent through the background worker
 *   - optionally adds the page's movie/series (anime TV → Sonarr anime) to
 *     Radarr/Sonarr as monitored, only when the scraped IMDb/TMDB/TVDB ID is
 *     confirmed by the *arr lookup
 *
 * The UI lives in a shadow root so ext.to's CSS cannot touch it, and styles are
 * applied as a constructable stylesheet so a strict page CSP cannot block them.
 *
 * Since late 2025 ext.to no longer puts magnets in the HTML: a detail page
 * carries the numeric torrent id plus page tokens, and the magnet comes from
 * POST /ajax/getTorrentMagnet.php (list rows use /ajax/getSearchMagnet.php).
 */

(() => {
  "use strict";

  if (window.__ext2qbInjected) return;
  window.__ext2qbInjected = true;

  const TAG = "ext2qb";
  const LAST_CATEGORY_KEY = "lastCategory";
  const PANEL_POS_KEY = "panelPosition";
  const HASH_CACHE_KEY = "torrentHashCache";
  const HASH_CACHE_MAX = 1500;

  // Row-ish containers used to find the title that belongs to a magnet.
  const ROW_SELECTOR = [
    "tr",
    "li",
    "article",
    ".torrent",
    ".torrent-item",
    ".list-group-item",
    ".card",
    ".result",
    ".results-row",
    "[data-torrent]",
    "[data-hash]"
  ].join(",");

  const state = {
    items: [], // [{ magnet, torrentId, title, hash }]
    categories: null, // null = not loaded yet
    category: "",
    manualCategory: false, // true after the user picks from the dropdown
    activeInline: null, // { item, host, button, label } after clicking an inline qB button
    panelPos: null, // { left, top } in viewport px; persisted in storage
    busy: false,
    arrSettings: null, // public settings from background (no keys)
    libraryHint: null, // { kind, anime, ids, title, year } for the current page
    arrBusy: false,
    arrDone: false,
    arrStatusText: "",
    arrStatusKind: "",
    qbHashes: null, // Set of lowercase infohashes already in qBittorrent
    qbHashesPromise: null,
    qbHashesFailedAt: 0,
    hashCache: new Map(), // ext.to torrent id -> infohash (persisted)
    hashCacheLoaded: false
  };

  /* ------------------------------------------------------------------ *
   * Page adapters — category pre-selection (milestone 4)
   * ------------------------------------------------------------------ */

  // ext.to browse URL `?cat=` ids, and the first path segment of category links.
  const CAT_KIND_BY_CAT_ID = {
    "1": "movies",
    "2": "series",
    "3": "music",
    "4": "games",
    "5": "apps",
    "6": "books",
    "7": "anime",
    "8": "other"
  };

  const CAT_KIND_BY_PATH = {
    movies: "movies",
    movie: "movies",
    films: "movies",
    tv: "series",
    series: "series",
    shows: "series",
    anime: "anime",
    music: "music",
    games: "games",
    game: "games",
    apps: "apps",
    software: "apps",
    books: "books",
    book: "books",
    other: "other"
  };

  // qBittorrent category names are user-defined; match common spellings.
  const CATEGORY_ALIASES = {
    movies: ["movies", "movie", "films", "film"],
    series: ["series", "tv", "tv series", "tv shows", "tv-series", "tv-shows", "shows", "show"],
    anime: ["anime", "anime series", "anime-series", "anime movies", "anime-movies"],
    music: ["music", "audio"],
    games: ["games", "game"],
    apps: ["apps", "app", "applications", "software"],
    books: ["books", "book", "ebooks", "ebook"],
    other: ["other", "misc", "miscellaneous"]
  };

  function kindForHref(href) {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, location.origin);
    } catch {
      return null;
    }
    if (url.origin !== location.origin) return null;

    const cat = url.searchParams.get("cat");
    if (cat && CAT_KIND_BY_CAT_ID[cat]) return CAT_KIND_BY_CAT_ID[cat];

    const first = url.pathname.toLowerCase().split("/").filter(Boolean)[0] || "";
    return CAT_KIND_BY_PATH[first] || null;
  }

  function looksLikeAnime() {
    const text = document.body ? document.body.innerText || document.body.textContent || "" : "";
    if (!/\bAnimation\b/i.test(text)) return false;
    if (/\bLanguage:\s*Japanese\b/i.test(text)) return true;
    if (/\bCountry:\s*JP\b/i.test(text)) return true;
    const original = /Original name:\s*([^\n]{1,120})/i.exec(text);
    return Boolean(
      original && /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(original[1])
    );
  }

  // Logical ext.to kind: movies | series | anime | music | games | apps | books | other.
  function detectCategoryKind() {
    const url = new URL(location.href);

    // 1. Explicit page category: `?cat=` on browse/search, or /movies/ /tv/ ...
    const queryKind = CAT_KIND_BY_CAT_ID[url.searchParams.get("cat") || ""] || null;
    let kind = queryKind || kindForHref(url.pathname);

    // 2. Posted-in category links on torrent detail pages.
    if (!kind) {
      const main = document.querySelector(".detail-torrent-poster-info");
      if (main) {
        for (const anchor of main.querySelectorAll("a.cat-link, a[href]")) {
          const candidate = kindForHref(anchor.getAttribute("href"));
          if (candidate) {
            kind = candidate;
            break;
          }
        }
      }
    }

    // 3. Category links on list rows (movie page, IMDb search results, ...).
    if (!kind) {
      const rowKinds = new Set();
      for (const btn of document.querySelectorAll(".search-magnet-btn[data-id]")) {
        const row = btn.closest("tr, li, article") || btn.parentElement;
        if (!row) continue;
        for (const anchor of row.querySelectorAll(".related-posted a, .mobile-posted-block a")) {
          const candidate = kindForHref(anchor.getAttribute("href"));
          if (candidate) rowKinds.add(candidate);
        }
      }
      if (rowKinds.size === 1) kind = [...rowKinds][0];
    }

    // 4. Page shape: episode/show URLs, movie metadata pages, titles.
    if (!kind) {
      if (url.searchParams.has("s")) kind = "series";
      else if (/-m\d+\/?$/.test(url.pathname)) kind = "movies";
      else if (/-s\d+\/?$/.test(url.pathname)) kind = "series";
    }
    if (!kind) {
      const movieInfo = document.querySelector(".movie-info");
      if (movieInfo && /\bMovie:/.test(textOf(movieInfo))) kind = "movies";
    }
    if (!kind) {
      const title = pageTitle();
      if (/\bS\d{1,2}E\d{1,2}\b/i.test(title)) kind = "series";
    }

    // 5. Anime override: ext.to files anime under TV/Movies, so recognise it
    //    from the metadata (Animation genre + Japanese language/country/title).
    if (kind === "anime") return "anime";
    if (looksLikeAnime()) return "anime";
    return kind;
  }

  // Map the detected kind to an existing qBittorrent category name, or null.
  function resolveCategoryHint(kind) {
    if (!kind || !Array.isArray(state.categories) || !state.categories.length) return null;
    const byLower = new Map(
      state.categories.map((name) => [String(name).trim().toLowerCase(), name])
    );
    for (const alias of CATEGORY_ALIASES[kind] || [kind]) {
      if (byLower.has(alias)) return byLower.get(alias);
    }
    return null;
  }

  // Milestone 4: return a qBittorrent category name derived from the page
  // (breadcrumb, URL, title), or null to fall back to the remembered category.
  function detectCategoryHint() {
    return resolveCategoryHint(detectCategoryKind());
  }

  // Page-level external IDs only. Related rows on detail pages can carry other
  // titles' IMDb IDs, so never scan arbitrary links across the whole document.
  function detectLibraryIds() {
    const ids = { imdb: "", tmdbMovie: "", tmdbTv: "", tvdb: "" };
    const anchors = document.querySelectorAll(
      ".detail-page-info-list a[href], .movie-info a[href], .ratingsBlock a[href]"
    );
    for (const anchor of anchors) {
      const href = anchor.getAttribute("href") || "";
      if (!ids.imdb) {
        const match = /imdb\.com\/title\/(tt\d{6,})/i.exec(href);
        if (match) ids.imdb = match[1].toLowerCase();
      }
      if (!ids.tmdbMovie || !ids.tmdbTv) {
        const match = /themoviedb\.org\/(tv|movie)\/(\d+)/i.exec(href);
        if (match) {
          if (match[1].toLowerCase() === "tv") {
            if (!ids.tmdbTv) ids.tmdbTv = match[2];
          } else if (!ids.tmdbMovie) {
            ids.tmdbMovie = match[2];
          }
        }
      }
      if (!ids.tvdb) {
        const match = /thetvdb\.com\/(?:[^"']*?(?:[?&]id=|\/series\/))(\d+)/i.exec(href);
        if (match) ids.tvdb = match[1];
      }
    }

    if (!ids.imdb) {
      for (const li of document.querySelectorAll(".detail-page-info-list li")) {
        if (!/imdb link/i.test(textOf(li))) continue;
        const match = /tt\d{6,}/i.exec(textOf(li));
        if (match) {
          ids.imdb = match[0].toLowerCase();
          break;
        }
      }
    }

    // IMDb search/browse pages carry the ID in the URL query.
    if (!ids.imdb) {
      try {
        const param = new URL(location.href).searchParams.get("imdb_id");
        const match = /tt\d{6,}/i.exec(param || "");
        if (match) ids.imdb = match[0].toLowerCase();
      } catch {
        /* ignore */
      }
    }

    return ids;
  }

  function jsonLdLibraryInfo() {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      const raw = (script.textContent || "").trim();
      if (!raw) continue;
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        continue;
      }
      const items = Array.isArray(data)
        ? data
        : Array.isArray(data?.["@graph"])
          ? data["@graph"]
          : [data];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const types = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]];
        const type = types.includes("Movie")
          ? "movie"
          : types.includes("TVSeries")
            ? "series"
            : null;
        if (!type) continue;
        const yearMatch = /^(\d{4})/.exec(String(item.datePublished || ""));
        return {
          type,
          name: typeof item.name === "string" ? item.name.trim() : "",
          year: yearMatch ? yearMatch[1] : ""
        };
      }
    }
    return null;
  }

  function infoLabelValue(pattern) {
    for (const li of document.querySelectorAll(".detail-page-info-list li")) {
      const strong = li.querySelector("strong");
      if (!strong) continue;
      const label = textOf(strong);
      if (!pattern.test(label)) continue;
      return textOf(li).slice(label.length).trim();
    }
    return "";
  }

  function headingWithYear() {
    for (const heading of document.querySelectorAll("h1, h2")) {
      const text = textOf(heading);
      const match = /\(\s*(\d{4})\b/.exec(text);
      if (match) return { text, year: match[1] };
    }
    return null;
  }

  function cleanHeadingTitle(value) {
    let text = String(value || "").trim();
    text = text.replace(/\s*\(\s*\d{4}\b.*$/, "").trim();
    text = text.replace(/\s*:\s*S\d{1,2}E\d{1,2}\b.*$/i, "").trim();
    text = text.replace(/\s*:\s*Season\s+\d+\b.*$/i, "").trim();
    text = text.replace(/\s*-\s*Season\s+\d+\b.*$/i, "").trim();
    return text;
  }

  // Milestone 6: return { kind: "movie" | "series", anime, ids, title, year }
  // or null when the page has no confirmed ID / unambiguous shape.
  function detectLibraryHint() {
    const ids = detectLibraryIds();
    if (!ids.imdb && !ids.tmdbMovie && !ids.tmdbTv && !ids.tvdb) return null;

    const ld = jsonLdLibraryInfo();
    const categoryKind = detectCategoryKind();
    const url = new URL(location.href);
    const headingCandidate = headingWithYear();
    const pageHeading = textOf(document.querySelector("h1"));

    let kind = ld?.type || null;
    if (!kind) {
      if (/-m\d+\/?$/.test(url.pathname)) kind = "movie";
      else if (
        /-s\d+\/?$/.test(url.pathname) ||
        url.searchParams.has("s") ||
        /\bS\d{1,2}E\d{1,2}\b/i.test(pageHeading || pageTitle())
      ) {
        kind = "series";
      }
    }
    if (!kind) {
      if (infoLabelValue(/^Movie:$/i)) kind = "movie";
      else if (infoLabelValue(/^Original name:$/i) || infoLabelValue(/^Type:$/i)) kind = "series";
    }
    if (!kind) {
      if (categoryKind === "movies") kind = "movie";
      else if (categoryKind === "series" || categoryKind === "anime") kind = "series";
    }
    if (!kind) return null;

    // Never use a TV TMDB id for a movie or vice versa.
    const tmdb = kind === "movie" ? ids.tmdbMovie : ids.tmdbTv;
    const libraryIds = {
      imdb: ids.imdb || "",
      tmdb: tmdb || "",
      tvdb: ids.tvdb || ""
    };
    if (!libraryIds.imdb && !libraryIds.tmdb && !libraryIds.tvdb) return null;

    let title = ld?.name || "";
    if (!title) {
      if (kind === "movie") title = infoLabelValue(/^Movie:$/i);
      else title = infoLabelValue(/^(?:TV Series|Series|Show):$/i);
    }
    if (!title && headingCandidate) title = cleanHeadingTitle(headingCandidate.text);
    if (!title && kind === "series") title = infoLabelValue(/^Original name:$/i);
    if (!title) {
      const h1Text = textOf(document.querySelector("h1"));
      if (h1Text && !/^search results/i.test(h1Text)) title = cleanHeadingTitle(h1Text);
    }
    if (!title) {
      title = textOf(document.querySelector("a.torrent-title-link b, a.torrent-title-link"));
    }
    if (!title) title = pageTitle();

    let year = ld?.year || "";
    if (!year) {
      const releaseYear = infoLabelValue(/^Release year:$/i);
      if (/^\d{4}$/.test(releaseYear)) year = releaseYear;
    }
    if (!year && headingCandidate) year = headingCandidate.year;
    if (!year) {
      const dateMatch = /\b(\d{4})\b/.exec(infoLabelValue(/^Release date:$/i));
      if (dateMatch) year = dateMatch[1];
    }

    const anime = kind === "series" && (categoryKind === "anime" || looksLikeAnime());
    return {
      kind,
      anime,
      ids: libraryIds,
      title: title || "Untitled",
      year: year || "",
      categoryKind: categoryKind || ""
    };
  }

  /* ------------------------------------------------------------------ *
   * Magnet extraction
   * ------------------------------------------------------------------ */

  function textOf(el) {
    return (el && el.textContent ? el.textContent : "").replace(/\s+/g, " ").trim();
  }

  function pageTitle() {
    const og = document.querySelector('meta[property="og:title"], meta[name="twitter:title"]');
    return (
      textOf(document.querySelector("h1")) ||
      (og && og.getAttribute("content")) ||
      (document.title || "").trim() ||
      location.pathname
    );
  }

  function rowFor(el) {
    return (el.closest && el.closest(ROW_SELECTOR)) || el.parentElement;
  }

  function itemTitle(el) {
    const row = rowFor(el);
    if (row) {
      const named = row.querySelector(
        "a.torrent-title-link, td.text-left .float-left a, a[href*='/torrent'], h1, h2, h3, h4"
      );
      const bold = named && named.querySelector("b");
      const namedText = textOf(bold || named);
      if (namedText.length > 3) return namedText;

      for (const anchor of row.querySelectorAll("a")) {
        const anchorText = textOf(anchor);
        if (anchorText.length > 12) return anchorText;
      }
    }
    return pageTitle();
  }

  function btih(magnet) {
    const match = /urn:btih:([a-z0-9]+)/i.exec(String(magnet || ""));
    if (!match) return "";
    const raw = match[1].toLowerCase();
    if (/^[a-f0-9]{40}$/.test(raw)) return raw;
    if (/^[a-z2-7]{32}$/.test(raw)) return base32ToHex(raw);
    return raw;
  }

  function base32ToHex(value) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const char of String(value || "").toUpperCase()) {
      const index = alphabet.indexOf(char);
      if (index < 0) return "";
      bits += index.toString(2).padStart(5, "0");
    }
    let hex = "";
    for (let i = 0; i + 4 <= bits.length; i += 4) {
      hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    }
    return hex;
  }

  function magnetFromHash(hash, name) {
    const dn = name ? `&dn=${encodeURIComponent(name)}` : "";
    return `magnet:?xt=urn:btih:${hash}${dn}`;
  }

  /* ------------------------------------------------------------------ *
   * ext.to magnet endpoints
   *
   * Since late 2025 ext.to no longer puts magnets in the HTML. Buttons carry
   * the numeric torrent id and the magnet is fetched on demand:
   *
   *   detail page  -> POST /ajax/getTorrentMagnet.php
   *                   window.pageToken, download_type=magnet
   *   list pages   -> POST /ajax/getSearchMagnet.php
   *                   window.searchPageToken (movie page, episode page,
   *                   IMDb/browse/search results)
   *
   * Both use timestamp (epoch seconds), hmac =
   * sha256("<torrent_id>|<timestamp>|<token>") and sessid = CSRF token
   * (<meta name="csrf-token"> or window.csrfToken). Response:
   * { "success": true, "url": "magnet:?..." }.
   *
   * Mirrors main.min.js / the pages' inline handleSearchMagnetDownload.
   * ------------------------------------------------------------------ */

  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  function trailingTorrentId(href) {
    const match = /-(\d+)\/?$/.exec(String(href || "").replace(/[?#].*$/, ""));
    return match ? match[1] : "";
  }

  function pageTokens() {
    const html = document.documentElement.innerHTML;
    const meta = document.querySelector('meta[name="csrf-token"]');
    const inline = (name) => {
      const match = new RegExp(`window\\.${name}\\s*=\\s*['"]([^'"]+)['"]`).exec(html);
      return match ? match[1] : "";
    };
    return {
      pageToken: inline("pageToken"),
      searchPageToken: inline("searchPageToken"),
      csrfToken:
        (meta && meta.getAttribute("content")) ||
        inline("csrfToken") ||
        ""
    };
  }

  async function fetchMagnetById(torrentId, mode = "torrent", extra = {}) {
    const isSearch = mode === "search";
    const { pageToken, searchPageToken, csrfToken } = pageTokens();
    const token = isSearch ? searchPageToken : pageToken;

    if (!token || !csrfToken) {
      throw new Error(
        `ext.to page tokens (${isSearch ? "searchPageToken" : "pageToken"} / csrf-token) not found — reload the page and retry.`
      );
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const hmac = await sha256Hex(`${torrentId}|${timestamp}|${token}`);

    const form = new URLSearchParams({
      torrent_id: String(torrentId),
      timestamp: String(timestamp),
      hmac,
      sessid: csrfToken
    });
    if (!isSearch) form.set("download_type", "magnet");
    if (isSearch) {
      // advanced-search-list.js sends these (empty unless the button has them).
      form.set("hash", String(extra.hash || ""));
      form.set("name", String(extra.name || ""));
    }

    const endpoint = isSearch ? "/ajax/getSearchMagnet.php" : "/ajax/getTorrentMagnet.php";
    const response = await fetch(`${location.origin}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        Accept: "application/json, text/javascript, */*; q=0.01"
      },
      body: form,
      credentials: "same-origin",
      cache: "no-store"
    });

    const text = (await response.text()).trim();
    if (!response.ok) {
      throw new Error(`ext.to magnet endpoint HTTP ${response.status}: ${text.slice(0, 120)}`);
    }

    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`ext.to magnet endpoint returned non-JSON: ${text.slice(0, 120)}`);
    }

    const magnet = String(payload?.url || payload?.magnet || "").trim();
    if (magnet.startsWith("magnet:?")) return magnet;
    if (payload?.hash) return magnetFromHash(String(payload.hash), pageTitle());

    throw new Error(
      payload?.error ||
        payload?.message ||
        `ext.to refused the magnet request: ${text.slice(0, 120)}`
    );
  }

  function collectMagnets() {
    const found = new Map();

    const push = (magnet, title) => {
      const value = String(magnet || "").trim();
      if (!/^magnet:\?/i.test(value)) return;
      const key = btih(value) || value;
      if (found.has(key)) return;
      found.set(key, {
        magnet: value,
        title: (title || "").trim() || "Untitled torrent",
        hash: btih(value)
      });
    };

    for (const anchor of document.querySelectorAll('a[href^="magnet:?"]')) {
      push(anchor.getAttribute("href"), itemTitle(anchor));
    }

    for (const el of document.querySelectorAll(
      "[data-magnet], [data-magnet-uri], [data-magnet-link]"
    )) {
      push(
        el.getAttribute("data-magnet") ||
          el.getAttribute("data-magnet-uri") ||
          el.getAttribute("data-magnet-link"),
        itemTitle(el)
      );
    }

    for (const el of document.querySelectorAll("[data-hash], [data-infohash]")) {
      const hash = (el.getAttribute("data-hash") || el.getAttribute("data-infohash") || "").trim();
      if (/^[a-f0-9]{40}$/i.test(hash)) {
        const title = itemTitle(el);
        push(magnetFromHash(hash, title), title);
      }
    }

    // Items resolved on demand through the ext.to magnet endpoints:
    //   list rows  .search-magnet-btn[data-id]          -> getSearchMagnet.php
    //   detail     .download-btn-magnet[data-id]        -> getTorrentMagnet.php
    //   related    .download-btn-magnet-related[data-id] -> getTorrentMagnet.php
    const pushLazy = (torrentId, title, mode, extra) => {
      const id = String(torrentId || "").trim();
      if (!/^\d+$/.test(id)) return;
      const key = `id:${id}`;
      if (found.has(key)) return;
      found.set(key, {
        magnet: "",
        torrentId: id,
        mode,
        searchHash: (extra && extra.hash) || "",
        searchName: (extra && extra.name) || "",
        title: (title || "").trim() || "Untitled torrent",
        hash: ""
      });
    };

    for (const el of document.querySelectorAll(".search-magnet-btn[data-id]")) {
      pushLazy(el.getAttribute("data-id"), itemTitle(el), "search", {
        hash: el.getAttribute("data-hash") || "",
        name: el.getAttribute("data-name") || ""
      });
    }

    for (const el of document.querySelectorAll(".download-btn-magnet[data-id]")) {
      pushLazy(el.getAttribute("data-id"), pageTitle(), "torrent");
    }

    for (const el of document.querySelectorAll(".download-btn-magnet-related[data-id]")) {
      pushLazy(el.getAttribute("data-id"), itemTitle(el), "torrent");
    }

    // A torrent detail page URL ends in "-<numeric id>/".
    if (found.size === 0) {
      const id = trailingTorrentId(location.href);
      if (id) pushLazy(id, pageTitle(), "torrent");
    }

    // Last resort: a magnet that only exists inside markup/JSON, not in an href.
    if (found.size === 0) {
      const match = /magnet:\?[^"'\s<>\\]+/.exec(document.documentElement.innerHTML);
      if (match) push(match[0].replace(/&amp;/g, "&"), pageTitle());
    }

    return [...found.values()];
  }

  /* ------------------------------------------------------------------ *
   * Messaging
   * ------------------------------------------------------------------ */

  function send(type, payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type, ...payload }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: "No response from the extension." });
      });
    });
  }

  /* ------------------------------------------------------------------ *
   * UI
   *
   * NV Legible Next (SIL OFL 1.1, bundled in fonts/) — Nico Verbruggen's
   * renamed variant of Atkinson Hyperlegible Next, an open-source sans-serif
   * with uniform stroke weight designed for readability. The bundled copy
   * has its slashed zero replaced with a plain (unslashed) zero. It is
   * loaded from the extension package so ext.to's CSP/offline state cannot
   * break it.
   * ------------------------------------------------------------------ */

  const FONT_FAMILY = "NV Legible Next";
  const FONT_STACK = `"${FONT_FAMILY}", "Atkinson Hyperlegible Next", "Atkinson Hyperlegible", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  const FONT_FILES = [
    { file: "fonts/NV_Legible_Next-Regular.woff2", weight: "400" },
    { file: "fonts/NV_Legible_Next-Bold.woff2", weight: "700" }
  ];

  function fontFaceCss() {
    return FONT_FILES.map(({ file, weight }) => `
      @font-face {
        font-family: "${FONT_FAMILY}";
        font-style: normal;
        font-weight: ${weight};
        font-display: swap;
        src: url("${chrome.runtime.getURL(file)}") format("woff2");
      }
    `).join("");
  }

  // Register the bundled font on the page itself so it works inside shadow
  // roots regardless of constructed-stylesheet @font-face support.
  function ensureFontsLoaded() {
    if (!document.fonts || typeof FontFace === "undefined") return;
    for (const { file, weight } of FONT_FILES) {
      const url = chrome.runtime.getURL(file);
      if (Array.from(document.fonts).some((f) => f.family.replace(/["']/g, "") === FONT_FAMILY && f.src && f.src.includes(file))) {
        continue;
      }
      try {
        const face = new FontFace(FONT_FAMILY, `url("${url}") format("woff2")`, {
          style: "normal",
          weight,
          display: "swap"
        });
        face.load().then((loaded) => document.fonts.add(loaded)).catch((error) => {
          console.warn("[ext2qb] font load failed:", error);
        });
      } catch (error) {
        console.warn("[ext2qb] font registration failed:", error);
      }
    }
  }

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }

    .fab {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      display: inline-flex; align-items: center; gap: 8px;
      padding: 10px 14px; border: 0; border-radius: 999px;
      background: #1f6feb; color: #fff; cursor: pointer;
      font: 600 14px/1 ${FONT_STACK};
      box-shadow: 0 6px 18px rgba(0, 0, 0, .35);
    }
    .fab:hover { background: #2f81f7; }
    .fab:active { transform: translateY(1px); }
    .fab-ico { font-size: 16px; }

    .panel {
      position: fixed; right: 18px; bottom: 72px; z-index: 2147483001;
      width: 340px; max-height: min(70vh, 560px);
      display: flex; flex-direction: column;
      background: #161b22; color: #e6edf3;
      border: 1px solid #30363d; border-radius: 12px;
      box-shadow: 0 12px 40px rgba(0, 0, 0, .55);
      font: 15px/1.5 ${FONT_STACK};
      overflow: hidden;
    }
    .panel[hidden] { display: none; }

    .hd {
      display: flex; align-items: center; gap: 6px;
      padding: 10px 12px; border-bottom: 1px solid #30363d;
      cursor: grab; user-select: none; touch-action: none;
    }
    .hd.dragging { cursor: grabbing; }
    .hd-title { flex: 1; font-weight: 600; font-size: 16px; }

    .icon-btn {
      width: 26px; height: 26px; padding: 0; border: 0; border-radius: 6px;
      background: transparent; color: #8b949e; cursor: pointer;
      font-size: 16px; line-height: 1;
    }
    .icon-btn:hover { background: #21262d; color: #e6edf3; }

    .bd { padding: 12px; overflow: auto; display: grid; gap: 10px; }

    .field { display: grid; gap: 4px; }
    .field label { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #8b949e; }

    select, textarea {
      width: 100%; padding: 7px 8px;
      background: #0d1117; color: #e6edf3;
      border: 1px solid #30363d; border-radius: 7px;
      font: 14px/1.4 ${FONT_STACK};
    }
    select:disabled { opacity: .6; }

    .list { display: grid; gap: 8px; }

    .item {
      display: grid; grid-template-columns: 1fr auto; gap: 8px;
      align-items: center;
      padding: 8px; border: 1px solid #30363d; border-radius: 8px;
      background: #0d1117;
    }
    .item-name {
      font-size: 14px; line-height: 1.45;
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical;
      overflow: hidden; word-break: break-word;
    }
    .item-meta { font-size: 12px; color: #8b949e; margin-top: 3px; }

    .btn {
      padding: 6px 10px; border: 1px solid #30363d; border-radius: 7px;
      background: #238636; color: #fff; cursor: pointer;
      font-family: inherit; font-weight: 600; font-size: 13px; line-height: 1;
      white-space: nowrap;
    }
    .btn:hover { filter: brightness(1.1); }
    .btn:disabled { opacity: .7; cursor: default; }
    .btn.done { background: #1f6feb; }
    .btn.ghost { background: #21262d; color: #e6edf3; width: 100%; margin-top: 6px; }

    .arr {
      display: grid; gap: 6px;
      padding: 9px; border: 1px solid #30363d; border-radius: 8px;
      background: #0d1117;
    }
    .arr[hidden] { display: none; }
    .arr-svc {
      font-size: 12px; text-transform: uppercase; letter-spacing: .04em;
      color: #8b949e;
    }
    .arr-name {
      font-size: 14px; font-weight: 600; line-height: 1.35;
      word-break: break-word;
    }
    .arr-ids { font-size: 12px; color: #8b949e; word-break: break-word; }
    .btn.arr-add { width: 100%; padding: 8px 10px; font-size: 13px; }
    .btn.arr-add.done { background: #1f6feb; }
    .arr-status { font-size: 13px; }
    .arr-status.ok { color: #3fb950; }
    .arr-status.err { color: #f85149; }

    .status { font-size: 14px; min-height: 1em; }
    .status.ok { color: #3fb950; }
    .status.err { color: #f85149; }

    .empty { margin: 0; font-size: 13px; color: #8b949e; }

    details.manual summary {
      cursor: pointer; font-size: 12px; color: #8b949e;
    }
    details.manual summary:hover { color: #e6edf3; }
  `;

  const TEMPLATE = `
    <button class="fab" type="button" title="Send this page's magnet to qBittorrent">
      <span class="fab-ico">&#8681;</span><span class="fab-txt">qBittorrent</span>
    </button>
    <div class="panel" hidden>
      <div class="hd" title="Drag to move · double-click to reset position">
        <span class="hd-title">Add to qBittorrent</span>
        <button class="icon-btn gear" type="button" title="Settings">&#9881;</button>
        <button class="icon-btn close" type="button" title="Close">&#215;</button>
      </div>
      <div class="bd">
        <div class="field">
          <label for="ext2qb-cat">Category</label>
          <select id="ext2qb-cat" class="cat"></select>
        </div>
        <div class="arr" hidden>
          <div class="arr-svc"></div>
          <div class="arr-name"></div>
          <div class="arr-ids"></div>
          <button class="btn arr-add" type="button">Add &amp; monitor</button>
          <div class="arr-status" role="status" aria-live="polite"></div>
        </div>
        <div class="list"></div>
        <div class="status" role="status" aria-live="polite"></div>
        <details class="manual">
          <summary>Magnet not detected? Paste it</summary>
          <textarea class="paste" rows="3" spellcheck="false"
            placeholder="magnet:?xt=urn:btih:..."></textarea>
          <button class="btn ghost add-paste" type="button">Add pasted magnet</button>
        </details>
        <button class="btn ghost copy-dump" type="button">Copy page info (for debugging)</button>
      </div>
    </div>
  `;

  function applyStyles(shadow) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(fontFaceCss() + CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement("style");
      style.textContent = fontFaceCss() + CSS;
      shadow.appendChild(style);
    }
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function buildUi() {
    const host = document.createElement("div");
    host.id = `${TAG}-host`;
    (document.body || document.documentElement).appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });
    applyStyles(shadow);

    const wrapper = document.createElement("div");
    wrapper.innerHTML = TEMPLATE;
    while (wrapper.firstChild) shadow.appendChild(wrapper.firstChild);

    return {
      shadow,
      fab: shadow.querySelector(".fab"),
      panel: shadow.querySelector(".panel"),
      select: shadow.querySelector(".cat"),
      arr: shadow.querySelector(".arr"),
      arrSvc: shadow.querySelector(".arr-svc"),
      arrName: shadow.querySelector(".arr-name"),
      arrIds: shadow.querySelector(".arr-ids"),
      arrAdd: shadow.querySelector(".arr-add"),
      arrStatus: shadow.querySelector(".arr-status"),
      list: shadow.querySelector(".list"),
      status: shadow.querySelector(".status"),
      paste: shadow.querySelector(".paste")
    };
  }

  let ui = null;

  function setStatus(text, kind) {
    ui.status.textContent = text || "";
    ui.status.className = `status${kind ? ` ${kind}` : ""}`;
  }

  function renderCategories() {
    const select = ui.select;

    if (state.categories === null) {
      select.innerHTML = '<option value="">Loading categories…</option>';
      select.disabled = true;
      return;
    }

    if (!state.categories.length) {
      select.innerHTML = '<option value="">No categories found</option>';
      select.disabled = true;
      return;
    }

    const names = state.categories.slice();
    if (state.category && !names.includes(state.category)) names.unshift(state.category);

    select.disabled = false;
    select.innerHTML = [
      '<option value="">(no category)</option>',
      ...names.map(
        (name) =>
          `<option value="${escapeHtml(name)}"${
            name === state.category ? " selected" : ""
          }>${escapeHtml(name)}</option>`
      )
    ].join("");
    select.value = state.category || "";
  }

  function renderList() {
    if (!state.items.length) {
      ui.list.innerHTML =
        '<p class="empty">No magnet found on this page.<br>' +
        "Open a torrent page, rescan, or paste a magnet below.</p>";
      return;
    }

    ui.list.innerHTML = "";
    for (const item of state.items) {
      const row = document.createElement("div");
      row.className = "item";

      const info = document.createElement("div");
      const name = document.createElement("div");
      name.className = "item-name";
      name.textContent = item.title;
      name.title = item.magnet;
      const meta = document.createElement("div");
      meta.className = "item-meta";
      meta.textContent = item.hash
        ? `${item.hash.slice(0, 12)}…`
        : item.torrentId
          ? `ext.to torrent #${item.torrentId}`
          : "magnet";
      info.append(name, meta);

      const button = document.createElement("button");
      button.className = "btn add";
      button.type = "button";
      button.textContent = "Add";
      button.addEventListener("click", () => addItem(item, button));

      row.append(info, button);
      ui.list.appendChild(row);
    }
  }

  function render() {
    renderCategories();
    renderLibrary();
    renderList();
  }

  async function applyCategoryDefault() {
    if (state.manualCategory) return;
    const hint = detectCategoryHint();
    if (hint) {
      state.category = hint;
      return;
    }
    const stored = await chrome.storage.local.get(LAST_CATEGORY_KEY);
    state.category = String(stored[LAST_CATEGORY_KEY] || "");
  }

  async function loadCategories() {
    const response = await send("qb:categories");

    if (response.ok) {
      state.categories = Array.isArray(response.categories) ? response.categories : [];
      await applyCategoryDefault();
    } else {
      state.categories = [];
      setStatus(`${response.error} — open the ⚙ settings.`, "err");
    }

    render();
  }

  function setArrStatus(text, kind) {
    state.arrStatusText = text || "";
    state.arrStatusKind = kind || "";
    if (!ui) return;
    ui.arrStatus.textContent = state.arrStatusText;
    ui.arrStatus.className = `arr-status${state.arrStatusKind ? ` ${state.arrStatusKind}` : ""}`;
  }

  function renderLibrary() {
    if (!ui) return;
    const hint = state.libraryHint;
    const ids = (hint && hint.ids) || {};
    if (!hint || !(ids.imdb || ids.tmdb || ids.tvdb)) {
      ui.arr.hidden = true;
      return;
    }
    ui.arr.hidden = false;

    const isMovie = hint.kind === "movie";
    const service = isMovie ? "Radarr" : "Sonarr";
    const target = isMovie ? "movie" : hint.anime ? "anime series" : "series";
    const configured = state.arrSettings
      ? Boolean(isMovie ? state.arrSettings.radarrConfigured : state.arrSettings.sonarrConfigured)
      : false;

    ui.arrSvc.textContent = `${service} · ${target}`;
    ui.arrName.textContent = `${hint.title || "Untitled"}${hint.year ? ` (${hint.year})` : ""}`;
    const idBits = [];
    if (ids.imdb) idBits.push(ids.imdb);
    if (ids.tmdb) idBits.push(`TMDB ${ids.tmdb}`);
    if (ids.tvdb) idBits.push(`TVDB ${ids.tvdb}`);
    ui.arrIds.textContent = idBits.join(" · ");

    ui.arrAdd.classList.toggle("done", state.arrDone);
    if (!state.arrSettings) {
      ui.arrAdd.disabled = true;
      ui.arrAdd.textContent = `Add & monitor in ${service}`;
    } else if (!configured) {
      ui.arrAdd.disabled = true;
      ui.arrAdd.textContent = `Add & monitor in ${service}`;
    } else if (state.arrBusy) {
      ui.arrAdd.disabled = true;
      ui.arrAdd.textContent = "Adding…";
    } else if (state.arrDone) {
      ui.arrAdd.disabled = true;
      ui.arrAdd.textContent = "Done ✓";
    } else {
      ui.arrAdd.disabled = false;
      ui.arrAdd.textContent = `Add & monitor in ${service}`;
    }

    let statusText = state.arrStatusText;
    let statusKind = state.arrStatusKind;
    if (!statusText) {
      if (!state.arrSettings) statusText = "Checking settings…";
      else if (!configured) {
        statusText = `${service} API key or quality profile/root folder not set — open ⚙ settings.`;
      }
    }
    ui.arrStatus.textContent = statusText;
    ui.arrStatus.className = `arr-status${statusKind ? ` ${statusKind}` : ""}`;
  }

  async function loadArrSettings() {
    const response = await send("settings:get");
    state.arrSettings = response.ok && response.settings ? response.settings : null;
  }

  async function addLibrary() {
    const hint = state.libraryHint;
    if (!hint || state.arrBusy) return;
    const service = hint.kind === "movie" ? "Radarr" : "Sonarr";

    state.arrBusy = true;
    state.arrDone = false;
    state.arrStatusText = "";
    state.arrStatusKind = "";
    renderLibrary();
    setArrStatus(`Looking up ${hint.title || "title"} in ${service}…`, "");

    try {
      const response = await send("arr:add", {
        target: hint.kind,
        kind: hint.anime ? "anime" : hint.kind,
        ids: hint.ids,
        title: hint.title,
        year: hint.year,
        search: Boolean(state.arrSettings && state.arrSettings.searchAfterAdd)
      });
      if (!response.ok) {
        setArrStatus(response.error || `Failed to add to ${service}.`, "err");
      } else {
        const result = response.result || {};
        const item = result.item || {};
        if (result.duplicate) {
          state.arrDone = true;
          if (item.monitored === true) {
            setArrStatus(`Already in ${service} (monitored — not changed).`, "ok");
          } else if (item.monitored === false) {
            setArrStatus(`Already in ${service} (unmonitored — not changed).`, "ok");
          } else {
            setArrStatus(`Already in ${service} — not changed.`, "ok");
          }
        } else {
          state.arrDone = true;
          const details = [];
          if (hint.kind === "series") details.push(hint.anime ? "anime" : "standard");
          if (item.rootFolderPath) details.push(item.rootFolderPath);
          setArrStatus(
            `Added ${item.title || hint.title || "title"} to ${service} as monitored` +
              `${details.length ? ` (${details.join(", ")})` : ""}.`,
            "ok"
          );
        }
      }
    } catch (error) {
      setArrStatus(error?.message || String(error), "err");
    }

    state.arrBusy = false;
    renderLibrary();
  }

  async function addItem(item, button) {
    if (state.busy) return;
    state.busy = true;

    const label = button.textContent;
    button.disabled = true;
    setStatus("");

    try {
      if (!item.magnet) {
        if (!item.torrentId) throw new Error("No magnet or torrent id for this item.");
        button.textContent = "Getting magnet…";
        item.magnet = await fetchMagnetById(item.torrentId, item.mode, {
          hash: item.searchHash,
          name: item.searchName
        });
        item.hash = btih(item.magnet);
      }

      button.textContent = "Adding…";
      const response = await send("qb:add", { magnet: item.magnet, category: state.category });

      if (response.ok) {
        const duplicate = Boolean(response.result && response.result.duplicate);
        button.textContent = duplicate ? "Already added" : "Added ✓";
        button.classList.add("done");
        if (item.hash && item.torrentId) {
          state.hashCache.set(item.torrentId, item.hash);
          saveHashCacheSoon();
          if (state.qbHashes instanceof Set) state.qbHashes.add(item.hash);
          markInlineByTorrentId(item.torrentId);
        }
        if (state.activeInline && state.activeInline.item === item) {
          const inline = state.activeInline;
          inline.button.textContent = "✓";
          inline.button.classList.add("done");
          inline.button.disabled = true;
          inline.button.title = duplicate
            ? "Already in qBittorrent"
            : "Added to qBittorrent";
          inline.host.setAttribute("data-ext2qb-added", "1");
        }
        setStatus(
          duplicate
            ? "Already in qBittorrent."
            : `Added to qBittorrent${state.category ? ` → ${state.category}` : " (no category)"}.`,
          "ok"
        );
        await chrome.storage.local.set({ [LAST_CATEGORY_KEY]: state.category });
      } else {
        button.disabled = false;
        button.textContent = label;
        setStatus(response.error || "Failed to add the torrent.", "err");
      }
    } catch (error) {
      button.disabled = false;
      button.textContent = label;
      setStatus(error?.message || String(error), "err");
    }

    state.busy = false;
  }

  function clampPanelPosition(left, top) {
    const rect = ui.panel.getBoundingClientRect();
    const width = rect.width || 340;
    const height = rect.height || 300;
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    return {
      left: Math.min(Math.max(Number(left) || 0, margin), maxLeft),
      top: Math.min(Math.max(Number(top) || 0, margin), maxTop)
    };
  }

  function applyPanelPosition() {
    if (!state.panelPos) return;
    const pos = clampPanelPosition(state.panelPos.left, state.panelPos.top);
    state.panelPos = pos;
    ui.panel.style.left = `${pos.left}px`;
    ui.panel.style.top = `${pos.top}px`;
    ui.panel.style.right = "auto";
    ui.panel.style.bottom = "auto";
  }

  function resetPanelPosition() {
    if (!ui) return;
    ui.panel.style.left = "";
    ui.panel.style.top = "";
    ui.panel.style.right = "";
    ui.panel.style.bottom = "";
  }

  function savePanelPosition() {
    if (!state.panelPos) return;
    chrome.storage.local.set({ [PANEL_POS_KEY]: state.panelPos });
  }

  async function loadPanelPosition() {
    try {
      const stored = await chrome.storage.local.get(PANEL_POS_KEY);
      const pos = stored && stored[PANEL_POS_KEY];
      if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
        state.panelPos = { left: pos.left, top: pos.top };
        if (ui && !ui.panel.hidden) applyPanelPosition();
      }
    } catch (error) {
      console.warn("[ext2qb] failed to load panel position:", error);
    }
  }

  function initPanelDrag() {
    const hd = ui.panel.querySelector(".hd");
    let drag = null;

    hd.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.target.closest("button")) return;
      const rect = ui.panel.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top
      };
      hd.setPointerCapture(event.pointerId);
      hd.classList.add("dragging");
      event.preventDefault();
    });

    hd.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const pos = clampPanelPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
      state.panelPos = pos;
      ui.panel.style.left = `${pos.left}px`;
      ui.panel.style.top = `${pos.top}px`;
      ui.panel.style.right = "auto";
      ui.panel.style.bottom = "auto";
    });

    const endDrag = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag = null;
      hd.classList.remove("dragging");
      if (hd.hasPointerCapture(event.pointerId)) hd.releasePointerCapture(event.pointerId);
      savePanelPosition();
    };
    hd.addEventListener("pointerup", endDrag);
    hd.addEventListener("pointercancel", endDrag);

    hd.addEventListener("dblclick", (event) => {
      if (event.target.closest("button")) return;
      state.panelPos = null;
      resetPanelPosition();
      chrome.storage.local.remove(PANEL_POS_KEY);
    });

    window.addEventListener("resize", () => {
      if (state.panelPos && ui && !ui.panel.hidden) applyPanelPosition();
    });
  }

  async function openPanel(singleItem) {
    if (singleItem) {
      state.items = [singleItem];
    } else {
      state.activeInline = null;
      state.items = collectMagnets();
    }
    state.libraryHint = detectLibraryHint();
    state.arrBusy = false;
    state.arrDone = false;
    state.arrStatusText = "";
    state.arrStatusKind = "";
    ui.panel.hidden = false;
    applyPanelPosition();
    render();

    const arrSettingsPromise = loadArrSettings().then(() => renderLibrary());
    if (state.categories === null) {
      await Promise.all([loadCategories(), arrSettingsPromise]);
    } else if (!state.manualCategory) {
      await Promise.all([applyCategoryDefault(), arrSettingsPromise]);
      render();
    } else {
      await arrSettingsPromise;
    }
  }

  /* ------------------------------------------------------------------ *
   * Inline qB buttons next to every ext.to magnet button (milestone 5)
   * ------------------------------------------------------------------ */

  const INLINE_TAG = "ext2qb-inline";
  const INLINE_CSS = `
    :host {
      display: inline-flex; align-items: center;
      vertical-align: text-bottom; margin-left: 4px;
    }
    :host([big]) { vertical-align: middle; margin-left: 6px; }
    button {
      display: inline-flex; align-items: center; justify-content: center;
      height: 24px; padding: 0 7px;
      border: 1px solid #1f6feb; border-radius: 3px;
      background: #1f6feb; color: #fff; cursor: pointer;
      font-family: ${FONT_STACK}; font-weight: 700; font-size: 12px; line-height: 1;
      white-space: nowrap;
    }
    :host([big]) button {
      height: 37px; padding: 0 12px; font-size: 14px; border-radius: 4px;
    }
    button:hover { background: #2f81f7; }
    button:active { transform: translateY(1px); }
    button:disabled { cursor: default; opacity: .9; }
    button.done { background: #238636; border-color: #238636; }
  `;

  let inlineSheet = null;

  /* ------------------------------------------------------------------ *
   * "Already in qBittorrent" detection
   *
   * The page does not expose infohashes, so the background worker returns the
   * hashes of every torrent in qBittorrent and each visible inline button
   * resolves its magnet lazily (same endpoint as clicking). Resolved hashes
   * are cached by ext.to torrent id in chrome.storage.local so revisiting a
   * page does not refetch them.
   * ------------------------------------------------------------------ */

  const hashQueue = [];
  let hashPumpRunning = false;
  let hashCacheSaveTimer = null;

  // Only resolve magnets for buttons the user can actually see (plus a small
  // margin), so a 50-row page does not fire 50 ext.to requests at once.
  const hashObserver =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              const host = entry.target;
              const job = host.__ext2qbHashJob;
              host.__ext2qbHashJob = null;
              hashObserver.unobserve(host);
              if (!job) continue;
              hashQueue.push(job);
              pumpHashChecks();
            }
          },
          { rootMargin: "200px 0px" }
        );

  async function loadHashCache() {
    if (state.hashCacheLoaded) return;
    state.hashCacheLoaded = true;
    try {
      const stored = await chrome.storage.local.get(HASH_CACHE_KEY);
      const raw = stored[HASH_CACHE_KEY];
      if (raw && typeof raw === "object") {
        for (const [id, value] of Object.entries(raw)) {
          const hash = String(typeof value === "string" ? value : value?.h || "")
            .trim()
            .toLowerCase();
          if (id && /^[a-f0-9]{40}$/.test(hash)) state.hashCache.set(String(id), hash);
        }
      }
    } catch {
      /* the cache is an optimization only */
    }
  }

  function saveHashCacheSoon() {
    if (hashCacheSaveTimer) return;
    hashCacheSaveTimer = setTimeout(async () => {
      hashCacheSaveTimer = null;
      try {
        const entries = [...state.hashCache.entries()].slice(-HASH_CACHE_MAX);
        await chrome.storage.local.set({ [HASH_CACHE_KEY]: Object.fromEntries(entries) });
      } catch {
        /* ignore quota errors */
      }
    }, 1000);
  }

  async function loadQbHashes() {
    if (state.qbHashes instanceof Set) return state.qbHashes;
    if (state.qbHashesPromise) return state.qbHashesPromise;
    if (state.qbHashesFailedAt && Date.now() - state.qbHashesFailedAt < 30000) return null;

    state.qbHashesPromise = send("qb:hashes")
      .then((response) => {
        if (!response.ok) throw new Error(response.error || "qBittorrent request failed.");
        const hashes = (response.result && response.result.hashes) || [];
        state.qbHashes = new Set(
          hashes.map((hash) => String(hash || "").trim().toLowerCase()).filter(Boolean)
        );
        state.qbHashesFailedAt = 0;
        return state.qbHashes;
      })
      .catch((error) => {
        state.qbHashesFailedAt = Date.now();
        console.warn("[ext2qb] qBittorrent torrent list unavailable:", error?.message || error);
        return null;
      })
      .finally(() => {
        state.qbHashesPromise = null;
      });

    return state.qbHashesPromise;
  }

  function markInlinePresent(host) {
    host.setAttribute("data-ext2qb-added", "1");
    const button = host.shadowRoot && host.shadowRoot.querySelector("button");
    if (!button || button.classList.contains("done")) return;
    button.textContent = "✓";
    button.classList.add("done");
    button.disabled = true;
    button.title = "Already in qBittorrent";
  }

  function markInlineByTorrentId(torrentId) {
    const id = String(torrentId || "");
    if (!id) return;
    for (const host of document.querySelectorAll(`${INLINE_TAG}[data-ext2qb-id]`)) {
      if (host.getAttribute("data-ext2qb-id") === id) markInlinePresent(host);
    }
  }

  function queueHashCheck(host, magnetEl, mode, torrentId) {
    const id = String(torrentId || "").trim();
    if (!id) return;
    const job = { host, magnetEl, mode, torrentId: id };
    if (hashObserver) {
      host.__ext2qbHashJob = job;
      hashObserver.observe(host);
      return;
    }
    hashQueue.push(job);
    pumpHashChecks();
  }

  async function pumpHashChecks() {
    if (hashPumpRunning) return;
    hashPumpRunning = true;
    try {
      await loadHashCache();
      const hashes = await loadQbHashes();
      // No qBittorrent key/connection, or an empty library: nothing can match.
      if (!hashes) {
        hashQueue.length = 0;
        return;
      }
      if (hashes.size === 0) {
        hashQueue.length = 0;
        return;
      }

      while (hashQueue.length) {
        const job = hashQueue.shift();
        if (!job.host.isConnected) continue;
        if (job.host.getAttribute("data-ext2qb-added") === "1") continue;

        let hash = state.hashCache.get(job.torrentId) || "";
        if (!hash) {
          const dataHash = String(job.magnetEl.getAttribute("data-hash") || "")
            .trim()
            .toLowerCase();
          if (/^[a-f0-9]{40}$/.test(dataHash)) hash = dataHash;
        }

        if (!hash) {
          try {
            const magnet = await fetchMagnetById(job.torrentId, job.mode, {
              hash: job.magnetEl.getAttribute("data-hash") || "",
              name: job.magnetEl.getAttribute("data-name") || ""
            });
            hash = btih(magnet);
          } catch (error) {
            console.warn(
              "[ext2qb] could not resolve torrent hash",
              job.torrentId,
              error?.message || error
            );
          }
        }

        if (hash) {
          state.hashCache.set(job.torrentId, hash);
          saveHashCacheSoon();
          if (hashes.has(hash)) markInlinePresent(job.host);
        }

        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    } finally {
      hashPumpRunning = false;
    }
  }

  function applyInlineStyles(shadow) {
    if (!inlineSheet) {
      try {
        inlineSheet = new CSSStyleSheet();
        inlineSheet.replaceSync(fontFaceCss() + INLINE_CSS);
      } catch {
        inlineSheet = null;
      }
    }
    if (inlineSheet) {
      shadow.adoptedStyleSheets = [inlineSheet];
    } else {
      const style = document.createElement("style");
      style.textContent = fontFaceCss() + INLINE_CSS;
      shadow.appendChild(style);
    }
  }

  function createInlineButton(magnetEl, mode, torrentId, big) {
    const host = document.createElement(INLINE_TAG);
    host.setAttribute("data-ext2qb-id", torrentId);
    if (big) host.setAttribute("big", "");

    const shadow = host.attachShadow({ mode: "open" });
    applyInlineStyles(shadow);

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = big ? "⇩ qBittorrent" : "⇩ qB";
    button.title = "Send this torrent to qBittorrent";

    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openPanelForInline(host, magnetEl, mode, torrentId, button);
    });

    shadow.appendChild(button);
    return host;
  }

  async function openPanelForInline(host, magnetEl, mode, torrentId, button) {
    const items = collectMagnets();
    const id = String(torrentId);
    let item =
      items.find((entry) => entry.torrentId === id && entry.mode === mode) ||
      items.find((entry) => entry.torrentId === id);

    if (!item) {
      item = {
        magnet: "",
        torrentId: id,
        mode,
        searchHash: magnetEl.getAttribute("data-hash") || "",
        searchName: magnetEl.getAttribute("data-name") || "",
        title:
          (mode === "torrent" && !magnetEl.matches(".download-btn-magnet-related")
            ? pageTitle()
            : itemTitle(magnetEl)) || pageTitle(),
        hash: ""
      };
    }

    state.activeInline = { item, host, button };
    await openPanel(item);
  }

  function injectInlineButtons() {
    for (const magnetEl of document.querySelectorAll(".search-magnet-btn[data-id]")) {
      if (magnetEl.dataset.ext2qbBound) continue;
      magnetEl.dataset.ext2qbBound = "1";
      const torrentId = magnetEl.getAttribute("data-id");
      const host = createInlineButton(magnetEl, "search", torrentId, false);
      magnetEl.insertAdjacentElement("afterend", host);
      queueHashCheck(host, magnetEl, "search", torrentId);
    }

    for (const magnetEl of document.querySelectorAll(".download-btn-magnet[data-id]")) {
      if (magnetEl.dataset.ext2qbBound) continue;
      magnetEl.dataset.ext2qbBound = "1";
      const torrentId = magnetEl.getAttribute("data-id");
      const host = createInlineButton(magnetEl, "torrent", torrentId, true);
      magnetEl.insertAdjacentElement("afterend", host);
      queueHashCheck(host, magnetEl, "torrent", torrentId);
    }

    // Detail pages list related torrents in `.related-torrents-table`; their
    // magnet buttons use `.download-btn-magnet-related[data-id]` and the same
    // `getTorrentMagnet.php` endpoint (/ajax/getTorrentMagnet.php with
    // window.pageToken), so treat them as small per-row torrent buttons.
    for (const magnetEl of document.querySelectorAll(".download-btn-magnet-related[data-id]")) {
      if (magnetEl.dataset.ext2qbBound) continue;
      magnetEl.dataset.ext2qbBound = "1";
      const torrentId = magnetEl.getAttribute("data-id");
      const host = createInlineButton(magnetEl, "torrent", torrentId, false);
      magnetEl.insertAdjacentElement("afterend", host);
      queueHashCheck(host, magnetEl, "torrent", torrentId);
    }
  }

  let inlineTimer = null;
  function scheduleInlineInject() {
    if (inlineTimer) return;
    inlineTimer = setTimeout(() => {
      inlineTimer = null;
      injectInlineButtons();
    }, 120);
  }

  function init() {
    ensureFontsLoaded();
    ui = buildUi();
    initPanelDrag();
    loadPanelPosition();

    ui.fab.addEventListener("click", () => openPanel());

    ui.panel.querySelector(".close").addEventListener("click", () => {
      ui.panel.hidden = true;
    });

    ui.panel.querySelector(".gear").addEventListener("click", () => {
      send("open-options");
    });

    ui.select.addEventListener("change", () => {
      state.manualCategory = true;
      state.category = ui.select.value;
      chrome.storage.local.set({ [LAST_CATEGORY_KEY]: state.category });
    });

    ui.arrAdd.addEventListener("click", addLibrary);

    ui.panel.querySelector(".add-paste").addEventListener("click", async () => {
      const value = ui.paste.value.trim();
      if (!/^magnet:\?/i.test(value)) {
        setStatus("That does not look like a magnet link.", "err");
        return;
      }
      const button = ui.panel.querySelector(".add-paste");
      await addItem({ magnet: value, title: "Pasted magnet", hash: btih(value) }, button);
    });

    ui.panel.querySelector(".copy-dump").addEventListener("click", async () => {
      const json = JSON.stringify(debugApi.dump(), null, 2);
      try {
        await navigator.clipboard.writeText(json);
        setStatus("Page info copied to clipboard.", "ok");
      } catch {
        const details = ui.panel.querySelector("details.manual");
        if (details) details.open = true;
        ui.paste.value = json;
        ui.paste.select();
        setStatus("Clipboard blocked — the info is in the box above, copy it.", "err");
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !ui.panel.hidden) ui.panel.hidden = true;
    });

    // Inline qB buttons next to every ext.to magnet button. ext.to's AJAX
    // list/filter/search swaps rows without reloading, so watch the DOM.
    injectInlineButtons();
    try {
      if (document.body && typeof MutationObserver !== "undefined") {
        const observer = new MutationObserver((mutations) => {
          if (mutations.some((mutation) => mutation.addedNodes.length)) {
            scheduleInlineInject();
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }
    } catch (error) {
      console.warn("[ext2qb] inline observer failed:", error);
    }

    // ext.to may navigate client-side; rescan when the URL changes.
    let lastHref = location.href;
    setInterval(() => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      state.manualCategory = false;
      state.items = collectMagnets();
      state.libraryHint = detectLibraryHint();
      state.arrBusy = false;
      state.arrDone = false;
      state.arrStatusText = "";
      state.arrStatusKind = "";
      injectInlineButtons();
      if (state.categories !== null) {
        applyCategoryDefault().then(() => {
          if (ui) render();
        });
      } else if (!ui.panel.hidden) {
        render();
      }
      if (!ui.panel.hidden) {
        loadArrSettings().then(() => renderLibrary());
      }
    }, 1000);
  }

  /* ------------------------------------------------------------------ *
   * Debug hook
   *
   * Exposed before the UI is built, so a UI error cannot hide it. It only
   * exists in this extension's isolated world: in DevTools pick
   * "EXT.to → qBittorrent" in the console context dropdown, not "top".
   * The dialog's "Copy page info" button does the same thing without any
   * console fiddling.
   * ------------------------------------------------------------------ */

  const debugApi = {
    scan: collectMagnets,
    magnet: (torrentId, mode = "torrent") => fetchMagnetById(torrentId, mode),
    tokens: pageTokens,
    categoryKind: detectCategoryKind,
    libraryHint: detectLibraryHint,
    dump: () => {
      const { pageToken, searchPageToken, csrfToken } = pageTokens();
      return {
        url: location.href,
        title: pageTitle(),
        categoryKind: detectCategoryKind(),
        categoryHint: detectCategoryHint(),
        category: state.category,
        categories: state.categories,
        qbHashes: state.qbHashes instanceof Set ? state.qbHashes.size : null,
        hashCacheSize: state.hashCache.size,
        libraryHint: detectLibraryHint(),
        arr: {
          hasSettings: Boolean(state.arrSettings),
          radarrConfigured: Boolean(state.arrSettings && state.arrSettings.radarrConfigured),
          sonarrConfigured: Boolean(state.arrSettings && state.arrSettings.sonarrConfigured),
          searchAfterAdd: Boolean(state.arrSettings && state.arrSettings.searchAfterAdd),
          done: state.arrDone
        },
        tokens: {
          pageToken: Boolean(pageToken),
          searchPageToken: Boolean(searchPageToken),
          csrfToken: Boolean(csrfToken)
        },
        items: collectMagnets()
      };
    },
    state
  };

  window.__ext2qb = debugApi;
  window.ext2qb = debugApi; // alias without the leading underscores

  try {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
      init();
    }
  } catch (error) {
    console.error("[ext2qb] init failed:", error);
    debugApi.uiError = String((error && error.stack) || error);
  }
})();
