/* Extremio — background service worker.
 * Handles qBittorrent Web API v2 calls, Radarr/Sonarr API v3 calls, and
 * Cinemeta metadata lookup for Stremio. Credentials stay out of the page.
 */

const DEFAULTS = Object.freeze({
  qbUrl: "http://192.168.68.60",
  qbPort: "8080",
  qbApiKey: "",
  startPaused: false,
  radarrUrl: "http://192.168.68.60",
  radarrPort: "7878",
  radarrApiKey: "",
  radarrQualityProfileId: "",
  radarrRootFolder: "/data/movies",
  sonarrUrl: "http://192.168.68.60",
  sonarrPort: "8989",
  sonarrApiKey: "",
  sonarrQualityProfileId: "",
  sonarrSeriesRootFolder: "/data/series",
  sonarrAnimeRootFolder: "/data/anime",
  searchAfterAdd: false
});

function buildServiceBase(rawUrl, rawPort, label) {
  const value = String(rawUrl || "").trim();
  if (!value) throw new Error(`${label} is empty.`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid http:// or https:// URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} must start with http:// or https://.`);
  }
  const portText = String(rawPort ?? "").trim();
  if (portText) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${label} port must be a number from 1 to 65535.`);
    }
    url.port = String(port);
  }
  const path = url.pathname.replace(/\/+$/, "");
  return url.origin + path;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

async function qbRequest(settings, path, init = {}) {
  const base = buildServiceBase(settings.qbUrl, settings.qbPort, "qBittorrent URL");
  const apiKey = String(settings.qbApiKey || "").trim();
  if (!apiKey) throw new Error("qBittorrent API key is not set — open the ⚙ settings.");
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", `Bearer ${apiKey}`);

  return fetch(base + path, {
    ...init,
    headers,
    cache: "no-store"
  });
}

async function readError(response) {
  let text = "";
  try {
    text = (await response.text()).trim();
  } catch {
    /* ignore */
  }
  return `qBittorrent HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`;
}

function categoryNames(data) {
  if (!data) return [];
  const values = Array.isArray(data) ? data : Object.values(data);
  return values
    .map((item) => (typeof item === "string" ? item : item?.name))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

async function getCategories(settings) {
  const response = await qbRequest(settings, "/api/v2/torrents/categories");
  if (!response.ok) throw new Error(await readError(response));
  return categoryNames(await response.json());
}

async function getTorrentHashes(settings) {
  const response = await qbRequest(settings, "/api/v2/torrents/info");
  if (!response.ok) throw new Error(await readError(response));
  const torrents = await response.json();
  const hashes = new Set();
  for (const torrent of Array.isArray(torrents) ? torrents : []) {
    for (const value of [torrent?.hash, torrent?.infohash_v1, torrent?.infohash_v2]) {
      const hash = String(value || "").trim().toLowerCase();
      if (hash) hashes.add(hash);
    }
  }
  return [...hashes];
}

async function testConnection(settings) {
  const versionResponse = await qbRequest(settings, "/api/v2/app/version");
  if (!versionResponse.ok) throw new Error(await readError(versionResponse));
  const version = (await versionResponse.text()).trim();
  const categories = await getCategories(settings);
  return { version, categories };
}

async function addTorrent(settings, magnet, category) {
  const value = String(magnet || "").trim();
  if (!value.startsWith("magnet:?")) {
    throw new Error("Not a magnet link.");
  }
  const form = new FormData();
  form.append("urls", value);
  if (category) form.append("category", category);
  if (settings.startPaused) {
    // qBittorrent 5.0 renamed `paused` to `stopped`; send both so the torrent is
    // not silently started by 5.x (server runs 5.3.1).
    form.append("stopped", "true");
    form.append("paused", "true");
  }

  const response = await qbRequest(settings, "/api/v2/torrents/add", {
    method: "POST",
    body: form
  });
  const text = (await response.text()).trim();
  // qBittorrent returns 409 Conflict when the torrent is already present.
  if (response.status === 409) {
    return { message: text || "Already added.", duplicate: true };
  }
  if (!response.ok) {
    throw new Error(`qBittorrent rejected the torrent (HTTP ${response.status}): ${text.slice(0, 300)}`);
  }
  if (/^fails/i.test(text)) {
    throw new Error("qBittorrent rejected the torrent (duplicate or invalid magnet).");
  }
  return { message: text || "Ok." };
}

/* ------------------------------------------------------------------ *
 * Sonarr / Radarr API v3 (milestone 6)
 *
 * Keys stay in the service worker; only boolean config flags are exposed
 * to content scripts. Lookup must confirm the scraped external ID before
 * anything is added, and search/download is off unless the user opted in.
 * ------------------------------------------------------------------ */

function serviceLabel(service) {
  return service === "radarr" ? "Radarr" : "Sonarr";
}

function arrConfig(settings, service) {
  const label = serviceLabel(service);
  const rawUrl = service === "radarr" ? settings.radarrUrl : settings.sonarrUrl;
  const rawPort = service === "radarr" ? settings.radarrPort : settings.sonarrPort;
  const apiKey = String(
    (service === "radarr" ? settings.radarrApiKey : settings.sonarrApiKey) || ""
  ).trim();
  if (!apiKey) throw new Error(`${label} API key is not set — open the ⚙ settings.`);
  const base = buildServiceBase(rawUrl, rawPort, `${label} URL`);
  return { label, base, apiKey };
}

async function arrRequest(settings, service, path, init = {}) {
  const { label, base, apiKey } = arrConfig(settings, service);
  const headers = new Headers(init.headers || {});
  headers.set("X-Api-Key", apiKey);
  headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  let signal;
  try {
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
      signal = AbortSignal.timeout(20000);
    }
  } catch {
    /* ignore */
  }
  const response = await fetch(base + path, {
    ...init,
    headers,
    signal,
    cache: "no-store"
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `${label} rejected the API key (HTTP ${response.status}). Check the key in settings.`
    );
  }
  return response;
}

async function arrHttpError(response, label) {
  let text = "";
  try {
    text = (await response.text()).trim();
  } catch {
    /* ignore */
  }
  let detail = text;
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data)) {
      detail = data
        .map((item) => {
          if (typeof item === "string") return item;
          const message = item?.errorMessage || item?.message || "";
          return message
            ? item.propertyName
              ? `${item.propertyName}: ${message}`
              : message
            : JSON.stringify(item);
        })
        .join("; ");
    } else if (data && typeof data === "object") {
      detail =
        data.message ||
        data.errorMessage ||
        (Array.isArray(data.errors) ? data.errors.join("; ") : text);
    }
  } catch {
    /* keep raw text */
  }
  return new Error(
    `${label} HTTP ${response.status}${detail ? `: ${String(detail).slice(0, 300)}` : ""}`
  );
}

async function arrJson(settings, service, path, init) {
  const label = serviceLabel(service);
  const response = await arrRequest(settings, service, path, init);
  if (!response.ok) throw await arrHttpError(response, label);
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
}

function normalizeImdbId(value) {
  const match = /tt\d{6,}/i.exec(String(value || ""));
  return match ? match[0].toLowerCase() : "";
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

async function testArrConnection(settings, service) {
  const status = await arrJson(settings, service, "/api/v3/system/status");
  const profiles = await arrJson(settings, service, "/api/v3/qualityprofile");
  const roots = await arrJson(settings, service, "/api/v3/rootfolder");
  return {
    appName: status?.appName || serviceLabel(service),
    version: status?.version || "",
    qualityProfiles: (Array.isArray(profiles) ? profiles : [])
      .filter((profile) => positiveNumber(profile?.id))
      .map((profile) => ({ id: profile.id, name: profile.name || `Profile ${profile.id}` })),
    rootFolders: (Array.isArray(roots) ? roots : [])
      .filter((root) => root?.path)
      .map((root) => ({ path: root.path, freeSpace: root.freeSpace }))
  };
}

function summarizeLibraryItem(item, extra = {}) {
  return {
    id: item?.id,
    title: item?.title || "",
    year: item?.year || "",
    imdbId: normalizeImdbId(item?.imdbId),
    tmdbId: item?.tmdbId || 0,
    tvdbId: item?.tvdbId || 0,
    monitored: typeof item?.monitored === "boolean" ? item.monitored : undefined,
    ...extra
  };
}

function isDuplicateError(error) {
  return /already (been )?added|already exists|has already been added/i.test(
    String(error?.message || "")
  );
}

async function addMovieToRadarr(settings, message) {
  const ids = message?.ids || {};
  const imdb = normalizeImdbId(ids.imdb);
  const tmdbId = positiveNumber(ids.tmdb);
  if (!imdb && !tmdbId) {
    throw new Error("No confirmed IMDb or TMDB ID was provided — not added.");
  }

  const profileId = positiveNumber(settings.radarrQualityProfileId);
  if (!profileId) {
    throw new Error("Choose a Radarr quality profile in the ⚙ settings.");
  }
  const rootFolderPath = String(settings.radarrRootFolder || "").trim();
  if (!rootFolderPath) {
    throw new Error("Choose a Radarr root folder in the ⚙ settings.");
  }

  const lookupPath = imdb
    ? `/api/v3/movie/lookup/imdb?imdbId=${encodeURIComponent(imdb)}`
    : `/api/v3/movie/lookup/tmdb?tmdbId=${encodeURIComponent(tmdbId)}`;
  const lookup = await arrJson(settings, "radarr", lookupPath);
  if (!lookup || typeof lookup !== "object" || Array.isArray(lookup)) {
    throw new Error("Radarr lookup returned no movie — not added.");
  }

  const lookupImdb = normalizeImdbId(lookup.imdbId);
  if (imdb && lookupImdb !== imdb) {
    throw new Error(
      `Radarr lookup ID mismatch (page ${imdb}, lookup ${lookupImdb || "none"}) — not added.`
    );
  }
  if (tmdbId && Number(lookup.tmdbId) !== tmdbId) {
    throw new Error(
      `Radarr lookup TMDB ID mismatch (page ${tmdbId}, lookup ${lookup.tmdbId || "none"}) — not added.`
    );
  }
  const confirmedTmdbId = positiveNumber(lookup.tmdbId);
  if (!confirmedTmdbId) {
    throw new Error("Radarr lookup has no TMDB ID — not added.");
  }

  const existingList = await arrJson(
    settings,
    "radarr",
    `/api/v3/movie?tmdbId=${encodeURIComponent(confirmedTmdbId)}`
  );
  const existing =
    (Array.isArray(existingList)
      ? existingList.find((movie) => Number(movie?.tmdbId) === confirmedTmdbId)
      : null) || (positiveNumber(lookup.id) ? lookup : null);
  if (existing) {
    return {
      duplicate: true,
      item: summarizeLibraryItem(existing, { rootFolderPath: existing.path || "" })
    };
  }

  const payload = {
    ...lookup,
    qualityProfileId: profileId,
    rootFolderPath,
    monitored: true,
    minimumAvailability: "released",
    addOptions: {
      searchForMovie: Boolean(settings.searchAfterAdd && message?.search)
    }
  };
  delete payload.id;
  delete payload.movieFile;
  delete payload.statistics;

  const response = await arrRequest(settings, "radarr", "/api/v3/movie", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  if (response.status === 400) {
    const error = await arrHttpError(response, "Radarr");
    if (isDuplicateError(error)) {
      return {
        duplicate: true,
        item: summarizeLibraryItem(lookup, { monitored: undefined, rootFolderPath })
      };
    }
    throw error;
  }
  if (!response.ok) throw await arrHttpError(response, "Radarr");

  const text = await response.text();
  let created = null;
  try {
    created = text.trim() ? JSON.parse(text) : null;
  } catch {
    /* fall back to the lookup item */
  }
  const item = created || lookup;
  return {
    added: true,
    item: summarizeLibraryItem(item, {
      rootFolderPath: item?.rootFolderPath || item?.path || rootFolderPath
    })
  };
}

async function addSeriesToSonarr(settings, message) {
  const ids = message?.ids || {};
  const imdb = normalizeImdbId(ids.imdb);
  const tmdbId = positiveNumber(ids.tmdb);
  const tvdbId = positiveNumber(ids.tvdb);
  if (!imdb && !tmdbId && !tvdbId) {
    throw new Error("No confirmed IMDb, TMDB or TVDB ID was provided — not added.");
  }

  const anime = message?.kind === "anime" || Boolean(message?.anime);
  const profileId = positiveNumber(settings.sonarrQualityProfileId);
  if (!profileId) {
    throw new Error("Choose a Sonarr quality profile in the ⚙ settings.");
  }
  const rootFolderPath = String(
    anime ? settings.sonarrAnimeRootFolder : settings.sonarrSeriesRootFolder
  ).trim();
  if (!rootFolderPath) {
    throw new Error(
      `Choose a Sonarr ${anime ? "anime" : "series"} root folder in the ⚙ settings.`
    );
  }

  const term = imdb ? `imdb:${imdb}` : tmdbId ? `tmdb:${tmdbId}` : `tvdb:${tvdbId}`;
  const results = await arrJson(
    settings,
    "sonarr",
    `/api/v3/series/lookup?term=${encodeURIComponent(term)}`
  );
  if (!Array.isArray(results) || !results.length) {
    throw new Error("Sonarr lookup returned no series — not added.");
  }

  const match = results.find((series) => {
    if (imdb) return normalizeImdbId(series?.imdbId) === imdb;
    if (tmdbId) return Number(series?.tmdbId) === tmdbId;
    return Number(series?.tvdbId) === tvdbId;
  });
  if (!match) {
    throw new Error("Sonarr lookup did not return a matching ID — not added.");
  }
  if (tmdbId && positiveNumber(match.tmdbId) && Number(match.tmdbId) !== tmdbId) {
    throw new Error(
      `Sonarr lookup TMDB ID mismatch (page ${tmdbId}, lookup ${match.tmdbId}) — not added.`
    );
  }
  if (tvdbId && positiveNumber(match.tvdbId) && Number(match.tvdbId) !== tvdbId) {
    throw new Error(
      `Sonarr lookup TVDB ID mismatch (page ${tvdbId}, lookup ${match.tvdbId}) — not added.`
    );
  }
  const confirmedTvdbId = positiveNumber(match.tvdbId);
  if (!confirmedTvdbId) {
    throw new Error("Sonarr lookup has no TVDB ID — not added.");
  }

  const existingList = await arrJson(
    settings,
    "sonarr",
    `/api/v3/series?tvdbId=${encodeURIComponent(confirmedTvdbId)}`
  );
  const existing =
    (Array.isArray(existingList)
      ? existingList.find((series) => Number(series?.tvdbId) === confirmedTvdbId)
      : null) || (positiveNumber(match.id) ? match : null);
  if (existing) {
    return {
      duplicate: true,
      item: summarizeLibraryItem(existing, {
        anime: existing.seriesType === "anime",
        rootFolderPath: existing.path || ""
      })
    };
  }

  const payload = {
    ...match,
    qualityProfileId: profileId,
    rootFolderPath,
    seasonFolder: true,
    monitored: true,
    seriesType: anime ? "anime" : "standard",
    monitorNewItems: "all",
    addOptions: {
      monitor: "all",
      searchForMissingEpisodes: Boolean(settings.searchAfterAdd && message?.search),
      searchForCutoffUnmetEpisodes: false
    }
  };
  delete payload.id;
  delete payload.statistics;
  delete payload.languageProfileId;

  const response = await arrRequest(settings, "sonarr", "/api/v3/series", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  if (response.status === 400) {
    const error = await arrHttpError(response, "Sonarr");
    if (isDuplicateError(error)) {
      return {
        duplicate: true,
        item: summarizeLibraryItem(match, { monitored: undefined, anime, rootFolderPath })
      };
    }
    throw error;
  }
  if (!response.ok) throw await arrHttpError(response, "Sonarr");

  const text = await response.text();
  let created = null;
  try {
    created = text.trim() ? JSON.parse(text) : null;
  } catch {
    /* fall back to the lookup item */
  }
  const item = created || match;
  return {
    added: true,
    item: summarizeLibraryItem(item, {
      anime,
      rootFolderPath: item?.rootFolderPath || item?.path || rootFolderPath
    })
  };
}

/* ------------------------------------------------------------------ *
 * Stremio metadata (Cinemeta)
 *
 * The Stremio detail route carries the IMDb ID. Cinemeta supplies the
 * title/year plus TMDB/TVDB IDs and the genre/country needed to route
 * anime series to the Sonarr anime root. Cached in memory per worker.
 * ------------------------------------------------------------------ */

const STREMIO_META_TTL_MS = 6 * 60 * 60 * 1000;
const stremioMetaCache = new Map();

async function fetchStremioMeta(message) {
  const mediaType =
    message?.mediaType === "movie" ? "movie" : message?.mediaType === "series" ? "series" : "";
  const imdb = normalizeImdbId(message?.id);
  if (!mediaType || !imdb) {
    throw new Error("Unsupported Stremio metadata ID.");
  }
  const cacheKey = `${mediaType}:${imdb}`;
  const cached = stremioMetaCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STREMIO_META_TTL_MS) {
    return cached.meta;
  }

  let signal;
  try {
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
      signal = AbortSignal.timeout(15000);
    }
  } catch {
    /* ignore */
  }
  let response;
  try {
    response = await fetch(
      `https://v3-cinemeta.strem.io/meta/${mediaType}/${encodeURIComponent(imdb)}.json`,
      { signal, cache: "no-store" }
    );
  } catch (error) {
    throw new Error(`Cinemeta request failed: ${error?.message || error}`);
  }
  if (!response.ok) {
    throw new Error(`Cinemeta HTTP ${response.status} for ${imdb}.`);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Cinemeta returned invalid JSON.");
  }
  const raw = data?.meta;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Cinemeta returned no metadata.");
  }
  const responseImdb = normalizeImdbId(raw.imdb_id) || normalizeImdbId(raw.id);
  if (responseImdb && responseImdb !== imdb) {
    throw new Error(`Cinemeta ID mismatch (${imdb} vs ${responseImdb}).`);
  }

  const yearMatch = /^\s*(\d{4})/.exec(String(raw.year || raw.releaseInfo || raw.released || ""));
  const genres = Array.isArray(raw.genres)
    ? raw.genres
    : Array.isArray(raw.genre)
      ? raw.genre
      : [];
  const meta = {
    imdbId: imdb,
    tvdbId: positiveNumber(raw.tvdb_id) ? String(positiveNumber(raw.tvdb_id)) : "",
    tmdbId: positiveNumber(raw.moviedb_id) ? String(positiveNumber(raw.moviedb_id)) : "",
    name: String(raw.name || "").trim(),
    year: yearMatch ? yearMatch[1] : "",
    genres: genres.map((value) => String(value || "").trim()).filter(Boolean),
    countries: String(raw.country || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    type: raw.type === "movie" || raw.type === "series" ? raw.type : mediaType
  };

  stremioMetaCache.set(cacheKey, { at: Date.now(), meta });
  if (stremioMetaCache.size > 100) {
    const oldest = stremioMetaCache.keys().next().value;
    stremioMetaCache.delete(oldest);
  }
  return meta;
}

function publicSettings(settings) {
  const hasRadarrKey = Boolean(String(settings.radarrApiKey || "").trim());
  const hasSonarrKey = Boolean(String(settings.sonarrApiKey || "").trim());
  return {
    qbUrl: settings.qbUrl,
    qbPort: settings.qbPort,
    startPaused: Boolean(settings.startPaused),
    hasApiKey: Boolean(String(settings.qbApiKey || "").trim()),
    searchAfterAdd: Boolean(settings.searchAfterAdd),
    hasRadarrKey,
    hasSonarrKey,
    radarrConfigured: Boolean(
      hasRadarrKey &&
        positiveNumber(settings.radarrQualityProfileId) &&
        String(settings.radarrRootFolder || "").trim()
    ),
    sonarrConfigured: Boolean(
      hasSonarrKey &&
        positiveNumber(settings.sonarrQualityProfileId) &&
        String(settings.sonarrSeriesRootFolder || "").trim() &&
        String(settings.sonarrAnimeRootFolder || "").trim()
    )
  };
}

async function handleMessage(message) {
  const stored = await getSettings();
  const type = message?.type;

  if (type === "settings:get") {
    return { settings: publicSettings(stored) };
  }

  if (type === "stremio:meta") {
    return { meta: await fetchStremioMeta(message) };
  }

  if (type === "open-options") {
    await chrome.runtime.openOptionsPage();
    return {};
  }

  const settings = message?.settings
    ? { ...stored, ...message.settings }
    : stored;

  if (type === "qb:test") {
    return { result: await testConnection(settings) };
  }

  if (type === "qb:categories") {
    return { categories: await getCategories(settings) };
  }

  if (type === "qb:hashes") {
    return { result: { hashes: await getTorrentHashes(settings) } };
  }

  if (type === "qb:add") {
    return {
      result: await addTorrent(settings, message.magnet, message.category || "")
    };
  }

  if (type === "arr:test") {
    const service = message.service === "radarr" ? "radarr" : "sonarr";
    return { result: await testArrConnection(settings, service) };
  }

  if (type === "arr:add") {
    if (message.target === "movie") {
      return { result: await addMovieToRadarr(settings, message) };
    }
    if (message.target === "series") {
      return { result: await addSeriesToSonarr(settings, message) };
    }
    throw new Error("Unknown library target — not added.");
  }

  throw new Error(`Unknown message type: ${type || "(none)"}`);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((data) => sendResponse({ ok: true, ...data }))
    .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
  return true;
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    chrome.runtime.openOptionsPage();
  }
});
