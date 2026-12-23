/* Extremio — Stremio web content script.
 *
 * Adds inline qBittorrent buttons to Torrentio (and other torrent addon)
 * stream rows on web.stremio.com, plus a floating panel with:
 *   - qBittorrent category pre-selection (same category aliases / last used)
 *   - Radarr / Sonarr add using the same stored config as the ext.to script
 *   - manual magnet paste for torrents whose stream button could not be added
 *
 * Stremio web stores each player route as:
 *   #/player/<base64(zlib(JSON stream object))>/<addon>/...
 * The stream object has infoHash, announce, name, description and
 * behaviorHints.filename. Only streams with an infoHash are handled (YouTube
 * trailers / HTTP / debrid streams are ignored).
 */

(() => {
  "use strict";

  if (window.__stremio2qbInjected) return;
  window.__stremio2qbInjected = true;

  const TAG = "stremio2qb";
  const LAST_CATEGORY_KEY = "lastCategory";
  const PANEL_POS_KEY = "panelPosition";

  // Same alias table / storage key as content.js so qBittorrent categories
  // behave the same on ext.to and Stremio.
  const CATEGORY_ALIASES = {
    movies: ["movies", "movie", "films", "film"],
    series: ["series", "tv", "tv series", "tv shows", "tv-series", "tv-shows", "shows", "show"],
    anime: ["anime", "anime series", "anime-series", "anime movies", "anime-movies"]
  };

  const state = {
    pageKey: "",
    route: null, // { type, metaId, videoId, season, episode, key }
    meta: null, // normalized Cinemeta metadata
    metaLoading: false,
    metaError: "",
    metaRequestId: 0,
    libraryHint: null, // { kind, anime, ids, title, year, categoryKind, episode }
    items: [], // [{ magnet, hash, title, addon, ... }]
    categories: null, // null = not loaded yet
    category: "",
    manualCategory: false,
    activeInline: null, // { host, button, item }
    panelPos: null,
    busy: false,
    arrSettings: null,
    arrBusy: false,
    arrDone: false,
    arrStatusText: "",
    arrStatusKind: "",
    lastPlayerHref: "", // stream link clicked most recently (player fallback)
    playerError: "",
    qbHashes: null, // Set of lowercase infohashes already in qBittorrent
    qbHashesPromise: null,
    qbHashesFailedAt: 0
  };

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

  function collapse(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  /* ------------------------------------------------------------------ *
   * Magnet helpers
   * ------------------------------------------------------------------ */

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

  function btih(magnet) {
    const match = /urn:btih:([a-z0-9]+)/i.exec(String(magnet || ""));
    if (!match) return "";
    const raw = match[1].toLowerCase();
    if (/^[a-f0-9]{40}$/.test(raw)) return raw;
    if (/^[a-z2-7]{32}$/.test(raw)) return base32ToHex(raw);
    return "";
  }

  function buildMagnet(infoHash, name, announce) {
    const parts = [`xt=urn:btih:${infoHash}`];
    if (name) parts.push(`dn=${encodeURIComponent(name)}`);
    const seen = new Set();
    for (const entry of Array.isArray(announce) ? announce : []) {
      const tracker = String(entry || "").trim();
      if (!tracker || seen.has(tracker)) continue;
      seen.add(tracker);
      parts.push(`tr=${encodeURIComponent(tracker)}`);
    }
    return `magnet:?${parts.join("&")}`;
  }

  function cleanTorrentName(raw) {
    let value = String(raw || "").replace(/\r/g, "");
    // Torrentio puts the release/torrent name on the first description line
    // and seeders/size/provider on following lines.
    value = value.split("\n").map((line) => line.trim()).find(Boolean) || "";
    value = value.split(/\s+(?:👤|💾|⚙️)/u)[0] || "";
    value = value.trim().replace(/^["']|["']$/g, "").trim();
    // A filename is a fallback for the magnet `dn`; qBittorrent uses this
    // when it cannot resolve the torrent metadata/name by itself.
    value = value.replace(/\.(mkv|mp4|avi|m4v|mov|webm|ts|m2ts|wmv|flv|torrent)$/i, "").trim();
    return value.slice(0, 300);
  }

  function streamTorrentName(stream) {
    return (
      cleanTorrentName(stream?.description) ||
      cleanTorrentName(stream?.behaviorHints?.filename) ||
      cleanTorrentName(stream?.name) ||
      String(stream?.infoHash || "").toLowerCase().slice(0, 40)
    );
  }

  function normalizeTitleForMatch(value) {
    return String(value || "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  }

  function titleAlreadyInTorrentName(mediaTitle, torrentName) {
    const wanted = normalizeTitleForMatch(mediaTitle);
    const haystack = normalizeTitleForMatch(torrentName);
    if (!wanted || !haystack) return false;
    return ` ${haystack} `.includes(` ${wanted} `);
  }

  function magnetWithName(magnet, name) {
    const value = String(magnet || "");
    if (!value.startsWith("magnet:?")) return value;
    const params = value
      .slice("magnet:?".length)
      .split("&")
      .filter((part) => part && !/^dn=/i.test(part));
    params.splice(params.length ? 1 : 0, 0, `dn=${encodeURIComponent(name)}`);
    return `magnet:?${params.join("&")}`;
  }

  /* ------------------------------------------------------------------ *
   * Stremio player payload decoding
   * ------------------------------------------------------------------ */

  const payloadCache = new Map();

  async function inflateBytes(bytes, format) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream is unavailable in this browser.");
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    return new Response(stream).text();
  }

  async function decodePlayerSegment(encodedSegment) {
    const variants = [encodedSegment];
    let current = encodedSegment;
    for (let i = 0; i < 2; i += 1) {
      try {
        const next = decodeURIComponent(current);
        if (!next || next === current) break;
        variants.push(next);
        current = next;
      } catch {
        break;
      }
    }

    for (const variant of variants) {
      const segment = variant.replace(/-/g, "+").replace(/_/g, "/").trim();
      if (!segment) continue;
      const padded = segment + "=".repeat((4 - (segment.length % 4)) % 4);

      let binary;
      try {
        binary = atob(padded);
      } catch {
        continue;
      }
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);

      let text;
      try {
        text = await inflateBytes(bytes, "deflate");
      } catch {
        try {
          text = await inflateBytes(bytes, "deflate-raw");
        } catch {
          continue;
        }
      }
      try {
        const value = JSON.parse(text);
        if (value && typeof value === "object" && !Array.isArray(value)) return value;
      } catch {
        // Try the next decoding variant.
      }
    }
    return null;
  }

  async function decodePlayerHref(href) {
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    const hash = url.hash || "";
    const marker = "#/player/";
    if (!hash.startsWith(marker)) return null;
    const rest = hash.slice(marker.length);
    if (!rest) return null;

    // Normally the encoded stream is one URL-encoded path segment. Some
    // navigations leave raw `/` characters from base64 in the hash, so try
    // the segment splits from shortest to longest until one inflates.
    const ends = [];
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "/") ends.push(i);
    }
    ends.push(rest.length);
    for (const end of ends) {
      const encodedSegment = rest.slice(0, end);
      if (!encodedSegment) continue;
      const value = await decodePlayerSegment(encodedSegment);
      if (value) return value;
    }
    return null;
  }

  function decodePlayerHrefCached(href) {
    const value = String(href || "");
    if (!value) return Promise.resolve(null);
    let promise = payloadCache.get(value);
    if (!promise) {
      promise = decodePlayerHref(value).catch((error) => {
        console.warn("[stremio2qb] player payload decode failed:", error?.message || error);
        return null;
      });
      payloadCache.set(value, promise);
    }
    return promise;
  }

  function groupLabel(anchor) {
    if (!anchor) return "";
    const group = anchor.closest("section[aria-label]");
    const panel = anchor.closest('section[aria-label="Streams"]');
    if (group && group !== panel) return String(group.getAttribute("aria-label") || "").trim();
    return "";
  }

  function addonLabel(stream) {
    return collapse(stream?.name);
  }

  function streamToItem(stream, anchor) {
    if (!stream || typeof stream !== "object") return null;
    const infoHash = String(stream.infoHash || "").trim().toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(infoHash)) return null; // torrents only

    const title = streamTorrentName(stream);
    return {
      magnet: buildMagnet(infoHash, title, stream.announce),
      source: "stream",
      hash: infoHash,
      title,
      addon: addonLabel(stream),
      provider: groupLabel(anchor),
      fileIdx: Number.isFinite(Number(stream.fileIdx)) ? Number(stream.fileIdx) : 0,
      description: String(stream.description || ""),
      filename: String(stream.behaviorHints?.filename || "")
    };
  }

  const itemCache = new Map();

  function itemForAnchor(anchor) {
    const href = anchor && anchor.getAttribute ? anchor.getAttribute("href") || "" : "";
    if (!href) return Promise.resolve(null);
    let promise = itemCache.get(href);
    if (!promise) {
      promise = decodePlayerHrefCached(href)
        .then((stream) => streamToItem(stream, anchor))
        .catch(() => null);
      itemCache.set(href, promise);
    }
    return promise;
  }

  function streamAnchors() {
    const scoped = document.querySelectorAll('section[aria-label="Streams"] a[href*="/player/"]');
    if (scoped.length) return [...scoped];
    // Fallback if the aria label changes; the class prefix stays stream-.
    return [...document.querySelectorAll('a[href*="/player/"]')].filter((anchor) => {
      const classes = String(anchor.className || "");
      return /(^|\s)stream-/.test(classes);
    });
  }

  async function collectStreams() {
    const anchors = streamAnchors();
    const items = await Promise.all(anchors.map((anchor) => itemForAnchor(anchor)));
    const seen = new Set();
    const result = [];
    for (const item of items) {
      if (!item || seen.has(item.hash)) continue;
      seen.add(item.hash);
      result.push(item);
    }
    return result;
  }

  /* ------------------------------------------------------------------ *
   * Fonts + UI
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
          console.warn("[stremio2qb] font load failed:", error);
        });
      } catch (error) {
        console.warn("[stremio2qb] font registration failed:", error);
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
    .fab[hidden] { display: none; }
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
    <button class="fab" type="button" title="Send Stremio torrents to qBittorrent">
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
          <label for="stremio2qb-cat">Category</label>
          <select id="stremio2qb-cat" class="cat"></select>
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

  let ui = null;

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

  function setStatus(text, kind) {
    if (!ui) return;
    ui.status.textContent = text || "";
    ui.status.className = `status${kind ? ` ${kind}` : ""}`;
  }

  /* ------------------------------------------------------------------ *
   * Categories
   * ------------------------------------------------------------------ */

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

  function detectCategoryKind() {
    return state.libraryHint ? state.libraryHint.categoryKind || "" : "";
  }

  function categoryKindFor(name) {
    const lower = String(name || "").trim().toLowerCase();
    if (!lower) return "";
    for (const kind of ["anime", "series", "movies"]) {
      if ((CATEGORY_ALIASES[kind] || []).includes(lower)) return kind;
    }
    return "";
  }

  // Series go to the Sonarr root matching the selected category: anime ->
  // anime folder/type, series -> standard series folder/type. If the category
  // is unrelated or unset, fall back to the automatic Cinemeta detection.
  function libraryAnimeFor(hint) {
    if (!hint || hint.kind !== "series") return false;
    const fromCategory = categoryKindFor(state.category);
    if (fromCategory === "anime") return true;
    if (fromCategory === "series") return false;
    return Boolean(hint.anime);
  }

  function detectCategoryHint() {
    return resolveCategoryHint(detectCategoryKind());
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

  /* ------------------------------------------------------------------ *
   * Stremio route / Cinemeta metadata / Radarr-Sonarr hint
   * ------------------------------------------------------------------ */

  function buildRoute(type, rawMetaId, rawVideoId) {
    let metaId;
    let videoId;
    try {
      metaId = decodeURIComponent(rawMetaId);
    } catch {
      metaId = rawMetaId;
    }
    try {
      videoId = rawVideoId ? decodeURIComponent(rawVideoId) : metaId;
    } catch {
      videoId = rawVideoId || metaId;
    }

    let season = "";
    let episode = "";
    if (type === "series") {
      const ep = /:(\d+):(\d+)$/.exec(videoId);
      if (ep) {
        season = ep[1];
        episode = ep[2];
      }
    }
    return {
      type,
      metaId,
      videoId,
      season,
      episode,
      key: `${type}:${metaId}:${videoId}`
    };
  }

  function parseDetailRoute() {
    const rawHash = String(location.hash || "");
    const match = /^#\/detail\/(movie|series)\/([^/?#]+)(?:\/([^/?#]+))?/.exec(rawHash);
    if (match) return buildRoute(match[1], match[2], match[3]);

    // Player route:
    // #/player/<encoded stream>/<streamTransport>/<metaTransport>/<type>/<id>/<videoId>
    if (rawHash.startsWith("#/player/")) {
      const playerMatch = /\/(movie|series)\/(tt\d+)(?:\/([^/?#]+))?\/?$/.exec(rawHash);
      if (playerMatch) return buildRoute(playerMatch[1], playerMatch[2], playerMatch[3]);
    }
    return null;
  }

  function formatEpisode(route) {
    if (!route || route.type !== "series" || !route.season) return "";
    return `S${route.season} E${route.episode}`;
  }

  function domMediaTitle() {
    const logo = document.querySelector('[class*="logo-"][title]');
    if (logo) {
      const value = collapse(logo.getAttribute("title"));
      if (value) return value;
    }
    const image = document.querySelector('[class*="logo-"] img[alt]');
    if (image) {
      const value = collapse(image.getAttribute("alt"));
      if (value) return value;
    }
    return "";
  }

  function isAnimeMeta(meta) {
    if (!meta) return false;
    const genres = (Array.isArray(meta.genres) ? meta.genres : []).map((value) =>
      String(value || "").toLowerCase()
    );
    const countries = (Array.isArray(meta.countries) ? meta.countries : []).map((value) =>
      String(value || "").toLowerCase()
    );
    const animated = genres.includes("animation") || genres.includes("anime");
    const japanese = countries.some((value) => /\bjapan\b/i.test(value)) || genres.includes("anime");
    return animated && japanese;
  }

  function refreshLibraryHint() {
    const route = state.route;
    if (!route) {
      state.libraryHint = null;
      return;
    }

    const isMovie = route.type === "movie";
    const meta = state.meta;
    const ids = { imdb: "", tmdb: "", tvdb: "" };
    if (meta) {
      ids.imdb = meta.imdbId || "";
      ids.tmdb = meta.tmdbId || "";
      ids.tvdb = meta.tvdbId || "";
    }
    if (!ids.imdb && /^tt\d{6,}$/i.test(route.metaId)) ids.imdb = route.metaId.toLowerCase();
    if (!ids.imdb && !ids.tmdb && !ids.tvdb) {
      state.libraryHint = null;
      return;
    }

    const metaAnime = Boolean(meta && isAnimeMeta(meta));
    const animeCategory = metaAnime;
    const anime = isMovie ? false : animeCategory;
    const title = (meta && meta.name) || domMediaTitle() || route.metaId;
    const year = (meta && meta.year) || "";
    const categoryKind = animeCategory ? "anime" : isMovie ? "movies" : "series";

    state.libraryHint = {
      kind: route.type,
      anime,
      ids,
      title,
      year,
      categoryKind,
      episode: formatEpisode(route),
      metaLoaded: Boolean(meta),
      metaAnime
    };
  }

  function loadMetadataForRoute(route, requestId) {
    if (!route || !/^tt\d{6,}$/i.test(route.metaId)) {
      state.metaLoading = false;
      refreshLibraryHint();
      return;
    }
    state.metaLoading = true;
    send("stremio:meta", { mediaType: route.type, id: route.metaId }).then((response) => {
      if (requestId !== state.metaRequestId) return;
      if (!state.route || state.route.key !== route.key) return;
      state.metaLoading = false;
      if (response && response.ok && response.meta && typeof response.meta === "object") {
        state.meta = response.meta;
        state.metaError = "";
      } else {
        state.meta = null;
        state.metaError = (response && response.error) || "Metadata unavailable.";
      }
      refreshLibraryHint();
      if (!state.manualCategory && state.categories !== null) {
        applyCategoryDefault().then(() => {
          if (ui && !ui.panel.hidden) render();
        });
      } else if (ui && !ui.panel.hidden) {
        render();
      }
    });
  }

  // Returns true when the page/title actually changed.
  function syncRoute() {
    const route = parseDetailRoute();
    const pageKey = route
      ? `route:${route.key}`
      : isPlayerView()
        ? "page:player"
        : `page:${location.hash || location.pathname}`;
    if (pageKey === state.pageKey) return false;

    state.pageKey = pageKey;
    state.route = route;
    state.meta = null;
    state.metaLoading = false;
    state.metaError = "";
    state.metaRequestId += 1;
    const requestId = state.metaRequestId;
    state.libraryHint = null;
    state.manualCategory = false;
    state.items = [];
    state.activeInline = null;
    state.arrBusy = false;
    state.arrDone = false;
    state.arrStatusText = "";
    state.arrStatusKind = "";

    refreshLibraryHint();

    if (state.categories !== null) {
      applyCategoryDefault().then(() => {
        if (ui && !ui.panel.hidden) render();
      });
    }
    if (route) loadMetadataForRoute(route, requestId);

    if (ui) {
      syncPlayerUi();
      if (!ui.panel.hidden) {
        render();
        loadArrSettings().then(() => {
          if (ui && !ui.panel.hidden) renderLibrary();
        });
      }
    }
    return true;
  }

  /* ------------------------------------------------------------------ *
   * qBittorrent already-present hashes
   * ------------------------------------------------------------------ */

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
        console.warn("[stremio2qb] qBittorrent torrent list unavailable:", error?.message || error);
        return null;
      })
      .finally(() => {
        state.qbHashesPromise = null;
      });

    return state.qbHashesPromise;
  }

  function markInlinePresent(host) {
    if (!host) return;
    host.setAttribute("data-stremio2qb-added", "1");
    const button = host.shadowRoot && host.shadowRoot.querySelector("button");
    if (!button || button.classList.contains("done")) return;
    button.textContent = "✓";
    button.classList.add("done");
    button.disabled = true;
    button.title = "Already in qBittorrent";
  }

  function markInlineByHash(hash) {
    const value = String(hash || "").trim().toLowerCase();
    if (!value) return;
    for (const host of document.querySelectorAll(`${INLINE_TAG}[data-hash]`)) {
      if (String(host.getAttribute("data-hash") || "").toLowerCase() === value) {
        markInlinePresent(host);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Inline buttons on torrent stream rows
   * ------------------------------------------------------------------ */

  const INLINE_TAG = "stremio2qb-inline";
  const INLINE_CSS = `
    :host {
      position: absolute;
      right: 0.875rem;
      top: 50%;
      transform: translateY(-50%);
      z-index: 2;
      display: inline-flex;
      align-items: center;
    }
    button {
      display: inline-flex; align-items: center; justify-content: center;
      height: 28px; padding: 0 9px;
      border: 1px solid #1f6feb; border-radius: 6px;
      background: #1f6feb; color: #fff; cursor: pointer;
      font-family: ${FONT_STACK}; font-weight: 700; font-size: 12px; line-height: 1;
      white-space: nowrap;
      box-shadow: 0 2px 8px rgba(0, 0, 0, .3);
    }
    button:hover { background: #2f81f7; }
    button:active { transform: translateY(1px); }
    button:disabled { cursor: default; opacity: .9; }
    button.done { background: #238636; border-color: #238636; }
  `;

  let inlineSheet = null;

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

  function createInlineButton(anchor, item, href) {
    const host = document.createElement(INLINE_TAG);
    host.setAttribute("data-href", href);
    host.setAttribute("data-hash", item.hash);

    const shadow = host.attachShadow({ mode: "open" });
    applyInlineStyles(shadow);

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "⇩ qB";
    button.title = `Send "${item.title}" to qBittorrent`;

    // Keep Stremio's anchor from navigating / starting playback.
    for (const type of ["pointerdown", "mousedown", "mouseup", "touchstart", "keydown"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    host.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      openPanelForInline(host, item, button);
    });

    shadow.appendChild(button);
    return host;
  }

  async function openPanelForInline(host, item, button) {
    state.activeInline = { host, button, item };
    await openPanel(item);
  }

  async function processAnchor(anchor, href) {
    let host = null;
    let item = null;
    try {
      item = await itemForAnchor(anchor);
      if (!item) {
        anchor.dataset.stremio2qbTorrent = "0";
        return; // not a torrent stream
      }
      anchor.dataset.stremio2qbTorrent = "1";
      if (!anchor.isConnected || anchor.getAttribute("href") !== href) return;
      if (anchor.querySelector(`:scope > ${INLINE_TAG}`)) return;

      // Reserve space beside Stremio's play button so the row stays readable.
      anchor.style.setProperty("position", "relative", "important");
      anchor.style.setProperty("padding-right", "6rem", "important");

      host = createInlineButton(anchor, item, href);
      anchor.appendChild(host);
    } finally {
      if (anchor.dataset.stremio2qbPending === href) {
        delete anchor.dataset.stremio2qbPending;
      }
    }
    if (host && item) {
      loadQbHashes().then((hashes) => {
        if (host.isConnected && hashes && hashes.has(item.hash)) markInlinePresent(host);
      });
    }
  }

  function injectInlineButtons() {
    for (const anchor of streamAnchors()) {
      const href = anchor.getAttribute("href") || "";
      if (!href) continue;
      const existing = anchor.querySelector(`:scope > ${INLINE_TAG}`);
      if (existing && existing.getAttribute("data-href") !== href) existing.remove();
      if (anchor.dataset.stremio2qbPending === href) continue;
      if (existing && existing.getAttribute("data-href") === href) continue;
      if (anchor.dataset.stremio2qbHref === href && anchor.dataset.stremio2qbTorrent === "0") continue;
      anchor.dataset.stremio2qbHref = href;
      anchor.dataset.stremio2qbPending = href;
      processAnchor(anchor, href);
    }
    syncPlayerUi();
  }

  /* ------------------------------------------------------------------ *
   * Player view: qB button in Stremio's bottom control bar
   * ------------------------------------------------------------------ */

  const PLAYER_TAG = "stremio2qb-player";
  let playerHost = null;

  function isPlayerView() {
    return /^#\/player\//.test(location.hash || "");
  }

  function activePlayerControlBar() {
    const nodes = document.querySelectorAll('[class*="control-bar-buttons-menu-container-"]');
    for (const node of nodes) {
      if (node.isConnected && node.getClientRects().length > 0) return node;
    }
    return null;
  }

  function inlineButtonClass(container) {
    const sample =
      container.querySelector('[class*="inline-button-"]') ||
      container.querySelector('[class*="control-bar-button-"]');
    if (!sample) return "";
    return (
      String(sample.className || "")
        .split(/\s+/)
        .find((token) => token.startsWith("inline-button-")) || ""
    );
  }

  const PLAYER_CSS = `
    :host {
      align-items: center;
      border-radius: 0.75rem;
      cursor: pointer;
      display: flex;
      flex: none;
      height: 4rem;
      justify-content: center;
      position: relative;
      transition: background-color 150ms ease;
      width: 4rem;
    }
    :host(:hover) {
      background-color: var(--surface-background-color, rgba(255, 255, 255, .12));
    }
    button {
      all: unset;
      align-items: center;
      border-radius: inherit;
      box-sizing: border-box;
      color: var(--player-foreground-color, #fff);
      cursor: pointer;
      display: flex;
      font-family: inherit;
      font-size: 1.4rem;
      font-weight: 700;
      height: 100%;
      justify-content: center;
      letter-spacing: -0.04em;
      line-height: 1;
      width: 100%;
    }
    button:focus-visible {
      outline: 2px solid var(--accent-background-color, #fff);
      outline-offset: -4px;
    }
  `;

  function playerAnchorForCurrentHash() {
    const targetHash = location.hash || "";
    if (!targetHash) return null;
    for (const anchor of document.querySelectorAll('a[href*="/player/"]')) {
      const href = anchor.getAttribute("href") || "";
      if (!href) continue;
      let url;
      try {
        url = new URL(href, location.href);
      } catch {
        continue;
      }
      if (url.hash === targetHash) return anchor;
    }
    return null;
  }

  async function openPlayerPanel() {
    let item = null;
    let stream = null;
    try {
      stream =
        (await decodePlayerHrefCached(location.href)) ||
        (await decodePlayerHrefCached(location.hash));
      if (stream) {
        item = streamToItem(stream, null);
      } else {
        // Last resort: reuse the stream link the user just clicked, if the
        // player URL itself could not be decoded.
        const anchor = playerAnchorForCurrentHash();
        if (anchor) {
          item = await itemForAnchor(anchor);
        } else if (state.lastPlayerHref && state.lastPlayerHref !== location.href) {
          const lastStream = await decodePlayerHrefCached(state.lastPlayerHref);
          item = streamToItem(lastStream, null);
        }
      }
    } catch (error) {
      console.warn("[stremio2qb] could not read the playing stream:", error?.message || error);
      state.playerError = error?.message || String(error);
    }
    if (!stream && !item) {
      state.playerError = state.playerError || "Could not decode the player link.";
    } else {
      state.playerError = "";
    }
    state.activeInline = null;
    await openPanel(item);
  }

  function createPlayerButton() {
    const host = document.createElement(PLAYER_TAG);
    host.setAttribute("data-stremio2qb-player", "1");
    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = PLAYER_CSS;
    shadow.appendChild(style);

    const button = document.createElement("button");
    button.type = "button";
    button.title = "Send the playing torrent to qBittorrent";
    button.setAttribute("aria-label", "Send the playing torrent to qBittorrent");
    button.textContent = "qB";
    shadow.appendChild(button);

    for (const type of ["pointerdown", "mousedown", "mouseup", "touchstart", "keydown"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    host.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      openPlayerPanel();
    });
    return host;
  }

  function syncPlayerUi() {
    if (!ui) return;
    const playerView = isPlayerView();
    if (ui.fab.hidden !== playerView) ui.fab.hidden = playerView;
    if (!playerView) return;

    const container = activePlayerControlBar();
    if (!container) return;

    if (!playerHost) playerHost = createPlayerButton();

    const inlineClass = inlineButtonClass(container);
    if (inlineClass && !playerHost.classList.contains(inlineClass)) {
      for (const token of [...playerHost.classList]) {
        if (token.startsWith("inline-button-")) playerHost.classList.remove(token);
      }
      playerHost.classList.add(inlineClass);
    }

    // Stremio's picture-in-picture button is the first native button here.
    const firstNative =
      [...container.children].find(
        (el) => el !== playerHost && el.tagName.toLowerCase() !== PLAYER_TAG
      ) || null;
    if (
      playerHost.parentElement !== container ||
      playerHost.nextElementSibling !== firstNative
    ) {
      container.insertBefore(playerHost, firstNative);
    }
  }

  /* ------------------------------------------------------------------ *
   * Panel rendering / actions
   * ------------------------------------------------------------------ */

  function setArrStatus(text, kind) {
    state.arrStatusText = text || "";
    state.arrStatusKind = kind || "";
    if (!ui) return;
    ui.arrStatus.textContent = state.arrStatusText;
    ui.arrStatus.className = `arr-status${state.arrStatusKind ? ` ${state.arrStatusKind}` : ""}`;
  }

  async function loadArrSettings() {
    const response = await send("settings:get");
    state.arrSettings = response.ok && response.settings ? response.settings : null;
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
    const anime = libraryAnimeFor(hint);
    const target = isMovie ? "movie" : anime ? "anime series" : "series";
    const configured = state.arrSettings
      ? Boolean(isMovie ? state.arrSettings.radarrConfigured : state.arrSettings.sonarrConfigured)
      : false;

    ui.arrSvc.textContent = `${service} · ${target}`;
    ui.arrName.textContent = `${hint.title || "Untitled"}${hint.year ? ` (${hint.year})` : ""}${
      hint.episode ? ` · ${hint.episode}` : ""
    }`;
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
      } else if (!hint.metaLoaded && !isMovie) {
        statusText = "Metadata not loaded; using the route IMDb ID.";
      }
    }
    ui.arrStatus.textContent = statusText;
    ui.arrStatus.className = `arr-status${statusKind ? ` ${statusKind}` : ""}`;
  }

  async function addLibrary() {
    const hint = state.libraryHint;
    if (!hint || state.arrBusy) return;
    const service = hint.kind === "movie" ? "Radarr" : "Sonarr";
    const anime = libraryAnimeFor(hint);

    state.arrBusy = true;
    state.arrDone = false;
    state.arrStatusText = "";
    state.arrStatusKind = "";
    renderLibrary();
    setArrStatus(`Looking up ${hint.title || "title"} in ${service}…`, "");

    try {
      const response = await send("arr:add", {
        target: hint.kind,
        kind: anime ? "anime" : hint.kind,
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
          if (hint.kind === "series") details.push(anime ? "anime" : "standard");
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

  function currentMediaTitle() {
    const hint = state.libraryHint;
    const candidates = [hint && hint.title, state.meta && state.meta.name, domMediaTitle()];
    for (const candidate of candidates) {
      const value = collapse(candidate);
      if (value && !/^tt\d+$/i.test(value)) return value;
    }
    return "";
  }

  async function currentMediaTitleAsync() {
    const known = currentMediaTitle();
    if (known) return known;
    const route = state.route;
    if (route && /^tt\d{6,}$/i.test(route.metaId)) {
      try {
        const response = await send("stremio:meta", {
          mediaType: route.type,
          id: route.metaId
        });
        const value = collapse(response && response.ok && response.meta && response.meta.name);
        if (value) return value;
      } catch {
        // Keep the original torrent name if metadata cannot be loaded.
      }
    }
    return "";
  }

  function itemDisplayTitle(item, mediaTitle) {
    const base = collapse(item && item.title);
    if (!base) return "";
    if (!item || item.source !== "stream") return base;
    const media = collapse(mediaTitle);
    if (!media || titleAlreadyInTorrentName(media, base)) return base;
    return `${media} - ${base}`.slice(0, 300).trim();
  }

  function magnetForItem(item, mediaTitle) {
    if (!item || !item.magnet) return "";
    if (item.source !== "stream") return item.magnet;
    const displayTitle = itemDisplayTitle(item, mediaTitle);
    if (!displayTitle || displayTitle === collapse(item.title)) return item.magnet;
    return magnetWithName(item.magnet, displayTitle);
  }

  async function addItem(item, button) {
    if (state.busy) return;
    state.busy = true;
    const label = button.textContent;
    button.disabled = true;
    setStatus("");

    try {
      button.textContent = "Adding…";
      const mediaTitle = await currentMediaTitleAsync();
      const magnet = magnetForItem(item, mediaTitle);
      const response = await send("qb:add", { magnet, category: state.category });

      if (response.ok) {
        const duplicate = Boolean(response.result && response.result.duplicate);
        button.textContent = duplicate ? "Already added" : "Added ✓";
        button.classList.add("done");
        if (item.hash) {
          if (!(state.qbHashes instanceof Set)) state.qbHashes = new Set();
          state.qbHashes.add(item.hash);
          markInlineByHash(item.hash);
        }
        if (state.activeInline && state.activeInline.item === item) {
          markInlinePresent(state.activeInline.host);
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

  function renderList() {
    if (!ui) return;
    if (!state.items.length) {
      ui.list.innerHTML = isPlayerView()
        ? `<p class="empty">${
            state.playerError
              ? "Could not read the playing torrent from the player link."
              : "This player stream is not a torrent."
          }<br>Paste a magnet below to add one.${
            state.playerError
              ? '<br><small>Use "Copy page info" below for debugging.</small>'
              : ""
          }</p>`
        : '<p class="empty">No torrent streams here yet.<br>' +
          "Open a title's stream list, or paste a magnet below.</p>";
      return;
    }
    ui.list.innerHTML = "";
    const mediaTitle = currentMediaTitle();
    for (const item of state.items) {
      const row = document.createElement("div");
      row.className = "item";

      const info = document.createElement("div");
      const name = document.createElement("div");
      name.className = "item-name";
      name.textContent = itemDisplayTitle(item, mediaTitle);
      name.title = magnetForItem(item, mediaTitle);
      const meta = document.createElement("div");
      meta.className = "item-meta";
      meta.textContent = [
        item.addon || item.provider || "",
        item.hash ? `${item.hash.slice(0, 12)}…` : "magnet",
        item.fileIdx ? `file #${item.fileIdx}` : ""
      ]
        .filter(Boolean)
        .join(" · ");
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
    if (!ui) return;
    renderCategories();
    renderLibrary();
    renderList();
  }

  function clampPanelPosition(left, top) {
    const rect = ui.panel.getBoundingClientRect();
    const width = rect.width || 350;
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
      console.warn("[stremio2qb] failed to load panel position:", error);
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
    syncRoute();
    if (singleItem) {
      state.items = [singleItem];
    } else if (isPlayerView()) {
      state.activeInline = null;
      state.items = [];
    } else {
      state.activeInline = null;
      state.items = await collectStreams();
    }
    refreshLibraryHint();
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
   * Debug hook (isolated world; console context "Extremio ...")
   * ------------------------------------------------------------------ */

  const debugApi = {
    scan: collectStreams,
    route: parseDetailRoute,
    decode: decodePlayerHrefCached,
    libraryHint: () => state.libraryHint,
    dump: () => ({
      url: location.href,
      hash: location.hash,
      lastPlayerHref: state.lastPlayerHref,
      playerError: state.playerError,
      route: state.route,
      libraryHint: state.libraryHint,
      meta: state.meta,
      metaLoading: state.metaLoading,
      metaError: state.metaError,
      category: state.category,
      categoryKind: detectCategoryKind(),
      categoryHint: detectCategoryHint(),
      categories: state.categories,
      qbHashes: state.qbHashes instanceof Set ? state.qbHashes.size : null,
      arr: {
        hasSettings: Boolean(state.arrSettings),
        radarrConfigured: Boolean(state.arrSettings && state.arrSettings.radarrConfigured),
        sonarrConfigured: Boolean(state.arrSettings && state.arrSettings.sonarrConfigured),
        searchAfterAdd: Boolean(state.arrSettings && state.arrSettings.searchAfterAdd),
        done: state.arrDone
      },
      items: state.items
    }),
    state
  };

  window.__stremio2qb = debugApi;
  window.__extremioStremio = debugApi;

  /* ------------------------------------------------------------------ *
   * Init + observers
   * ------------------------------------------------------------------ */

  function init() {
    ensureFontsLoaded();
    ui = buildUi();
    initPanelDrag();
    loadPanelPosition();

    ui.fab.addEventListener("click", () => {
      syncRoute();
      openPanel();
    });

    document.addEventListener(
      "click",
      (event) => {
        const target = event.target && event.target.closest ? event.target : null;
        const anchor = target
          ? target.closest('a[href*="/player/"]')
          : null;
        if (!anchor) return;
        const href = anchor.href || anchor.getAttribute("href") || "";
        if (href) state.lastPlayerHref = href;
      },
      true
    );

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
      renderLibrary();
    });

    ui.arrAdd.addEventListener("click", addLibrary);

    ui.panel.querySelector(".add-paste").addEventListener("click", async () => {
      const value = ui.paste.value.trim();
      if (!/^magnet:\?/i.test(value)) {
        setStatus("That does not look like a magnet link.", "err");
        return;
      }
      const button = ui.panel.querySelector(".add-paste");
      state.activeInline = null;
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

    let inlineTimer = null;
    const scheduleInline = () => {
      if (inlineTimer) return;
      inlineTimer = setTimeout(() => {
        inlineTimer = null;
        injectInlineButtons();
      }, 120);
    };

    let routeTimer = null;
    const scheduleRoute = () => {
      if (routeTimer) return;
      routeTimer = setTimeout(() => {
        routeTimer = null;
        if (syncRoute()) scheduleInline();
      }, 80);
    };

    window.addEventListener("hashchange", () => {
      scheduleRoute();
      scheduleInline();
    });
    window.addEventListener("popstate", scheduleRoute);

    try {
      if (document.body && typeof MutationObserver !== "undefined") {
        const observer = new MutationObserver((mutations) => {
          for (const mutation of mutations) {
            if (mutation.type === "attributes" || mutation.type === "childList") {
              scheduleInline();
              break;
            }
          }
        });
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["href"]
        });
      }
    } catch (error) {
      console.warn("[stremio2qb] observer failed:", error);
    }

    syncRoute();
    injectInlineButtons();
    setInterval(() => {
      if (syncRoute()) scheduleInline();
    }, 800);
  }

  try {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
      init();
    }
  } catch (error) {
    console.error("[stremio2qb] init failed:", error);
    debugApi.uiError = String((error && error.stack) || error);
  }
})();
