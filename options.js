/* EXT.to → qBittorrent — options page.
 *
 * DEFAULTS mirrors the object in background.js (no build step, so it is
 * duplicated on purpose — keep the two in sync).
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

const el = (id) => document.getElementById(id);
const out = el("out");

function showOut(text, kind) {
  out.hidden = false;
  out.className = `out${kind ? ` ${kind}` : ""}`;
  out.textContent = text;
}

function collect() {
  return {
    qbUrl: el("qbUrl").value.trim(),
    qbPort: el("qbPort").value.trim(),
    qbApiKey: el("qbApiKey").value.trim(),
    startPaused: el("startPaused").checked,
    radarrUrl: el("radarrUrl").value.trim(),
    radarrPort: el("radarrPort").value.trim(),
    radarrApiKey: el("radarrApiKey").value.trim(),
    radarrQualityProfileId: el("radarrQualityProfileId").value,
    radarrRootFolder: el("radarrRootFolder").value,
    sonarrUrl: el("sonarrUrl").value.trim(),
    sonarrPort: el("sonarrPort").value.trim(),
    sonarrApiKey: el("sonarrApiKey").value.trim(),
    sonarrQualityProfileId: el("sonarrQualityProfileId").value,
    sonarrSeriesRootFolder: el("sonarrSeriesRootFolder").value,
    sonarrAnimeRootFolder: el("sonarrAnimeRootFolder").value,
    searchAfterAdd: el("searchAfterAdd").checked
  };
}

function setSelect(select, items, selected, placeholder) {
  const sel = selected == null ? "" : String(selected);
  const list = [];
  for (const item of items || []) {
    const value = String(item.value);
    if (!value || list.some((entry) => entry.value === value)) continue;
    list.push({ value, label: item.label || value });
  }
  if (sel && !list.some((entry) => entry.value === sel)) {
    list.unshift({ value: sel, label: `${sel} (saved)` });
  }

  select.innerHTML = "";
  select.appendChild(new Option(placeholder || "Choose…", ""));
  for (const item of list) select.appendChild(new Option(item.label, item.value));
  select.value = sel && list.some((entry) => entry.value === sel) ? sel : "";
}

function fillProfiles(select, profiles, autoPick) {
  setSelect(
    select,
    (profiles || []).map((profile) => ({
      value: profile.id,
      label: profile.name || `Profile ${profile.id}`
    })),
    select.value,
    "Choose quality profile"
  );
  if (autoPick && !select.value) {
    const first = Array.from(select.options).find((option) => option.value);
    if (first) select.value = first.value;
  }
}

function fillRoots(select, roots, preferred, autoPick) {
  setSelect(
    select,
    (roots || []).map((root) => ({ value: root.path, label: root.path })),
    select.value,
    "Choose root folder"
  );
  if (autoPick && !select.value) {
    const options = Array.from(select.options).filter((option) => option.value);
    const pick = options.find((option) => option.value === preferred) || options[0];
    if (pick) select.value = pick.value;
  }
}

function applyArrResult(service, result, autoPick) {
  if (service === "radarr") {
    fillProfiles(el("radarrQualityProfileId"), result.qualityProfiles, autoPick);
    fillRoots(el("radarrRootFolder"), result.rootFolders, "/data/movies", autoPick);
  } else {
    fillProfiles(el("sonarrQualityProfileId"), result.qualityProfiles, autoPick);
    fillRoots(el("sonarrSeriesRootFolder"), result.rootFolders, "/data/series", autoPick);
    fillRoots(el("sonarrAnimeRootFolder"), result.rootFolders, "/data/anime", autoPick);
  }
}

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: "No response from the extension." });
    });
  });
}

function serviceLinkBase(urlValue, portValue) {
  try {
    const url = new URL(String(urlValue || "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    const port = String(portValue || "").trim();
    if (port) {
      if (!/^\d+$/.test(port)) return "";
      url.port = port;
    }
    const path = url.pathname.replace(/\/+$/, "");
    return url.origin + path;
  } catch {
    return "";
  }
}

function setLink(id, href) {
  const link = el(id);
  if (!link) return;
  link.href = href || "#";
}

function updateApiLinks() {
  const qbBase = serviceLinkBase(el("qbUrl").value, el("qbPort").value);
  setLink("qbApiLink", qbBase ? `${qbBase}/` : "#");
  const radarrBase = serviceLinkBase(el("radarrUrl").value, el("radarrPort").value);
  setLink("radarrApiLink", radarrBase ? `${radarrBase}/settings/general` : "#");
  const sonarrBase = serviceLinkBase(el("sonarrUrl").value, el("sonarrPort").value);
  setLink("sonarrApiLink", sonarrBase ? `${sonarrBase}/settings/general` : "#");
}

function setUrlAndPort(urlInput, portInput, rawUrl, rawPort, fallbackUrl, fallbackPort) {
  let urlValue = String(rawUrl || fallbackUrl || "").trim();
  let portValue = rawPort == null ? "" : String(rawPort).trim();
  if (urlValue) {
    try {
      const url = new URL(urlValue);
      if (url.port) {
        const urlPort = url.port;
        url.port = "";
        urlValue = url.origin + url.pathname.replace(/\/+$/, "");
        if (!portValue) portValue = urlPort;
      }
    } catch {
      /* leave the typed value untouched */
    }
  }
  urlInput.value = urlValue;
  portInput.value = portValue || String(fallbackPort || "");
}

async function testArr(service) {
  const label = service === "radarr" ? "Radarr" : "Sonarr";
  const button = el(service === "radarr" ? "testRadarr" : "testSonarr");
  button.disabled = true;
  showOut(`Testing ${label}…`);

  const settings = collect();
  await chrome.storage.local.set(settings);

  try {
    const response = await send({ type: "arr:test", service, settings });
    if (!response.ok) throw new Error(response.error || `${label} connection failed.`);
    const result = response.result || {};
    applyArrResult(service, result, true);
    await chrome.storage.local.set(collect());

    const profiles =
      (result.qualityProfiles || []).map((profile) => profile.name).join(", ") || "(none)";
    const roots = (result.rootFolders || []).map((root) => root.path).join(", ") || "(none)";
    showOut(
      `Connected to ${result.appName || label} ${result.version || ""}\n` +
        `Profiles: ${profiles}\n` +
        `Root folders: ${roots}`,
      "ok"
    );
  } catch (error) {
    showOut(
      `${error?.message || error}\n\nIf this is an auth error, open the link in the ${label} ` +
        "section above (Settings → General → Security → API Key).",
      "err"
    );
  } finally {
    button.disabled = false;
  }
}

async function refreshArrSilently(service) {
  const settings = collect();
  const key = service === "radarr" ? settings.radarrApiKey : settings.sonarrApiKey;
  if (!key) return;
  try {
    const response = await send({ type: "arr:test", service, settings });
    if (response.ok && response.result) {
      applyArrResult(service, response.result, false);
    }
  } catch {
    /* the Test button reports errors on demand */
  }
}

async function load() {
  const raw = await chrome.storage.local.get(null);
  const stored = { ...DEFAULTS, ...raw };

  setUrlAndPort(
    el("qbUrl"),
    el("qbPort"),
    raw.qbUrl,
    raw.qbPort,
    DEFAULTS.qbUrl,
    DEFAULTS.qbPort
  );
  el("qbApiKey").value = stored.qbApiKey || "";
  el("startPaused").checked = Boolean(stored.startPaused);

  setUrlAndPort(
    el("radarrUrl"),
    el("radarrPort"),
    raw.radarrUrl,
    raw.radarrPort,
    DEFAULTS.radarrUrl,
    DEFAULTS.radarrPort
  );
  el("radarrApiKey").value = stored.radarrApiKey || "";
  setSelect(
    el("radarrQualityProfileId"),
    [],
    stored.radarrQualityProfileId,
    "Choose quality profile"
  );
  setSelect(el("radarrRootFolder"), [], stored.radarrRootFolder, "Choose root folder");

  setUrlAndPort(
    el("sonarrUrl"),
    el("sonarrPort"),
    raw.sonarrUrl,
    raw.sonarrPort,
    DEFAULTS.sonarrUrl,
    DEFAULTS.sonarrPort
  );
  el("sonarrApiKey").value = stored.sonarrApiKey || "";
  setSelect(
    el("sonarrQualityProfileId"),
    [],
    stored.sonarrQualityProfileId,
    "Choose quality profile"
  );
  setSelect(el("sonarrSeriesRootFolder"), [], stored.sonarrSeriesRootFolder, "Choose root folder");
  setSelect(el("sonarrAnimeRootFolder"), [], stored.sonarrAnimeRootFolder, "Choose root folder");

  el("searchAfterAdd").checked = Boolean(stored.searchAfterAdd);
  updateApiLinks();

  refreshArrSilently("radarr");
  refreshArrSilently("sonarr");
}

for (const id of ["qbUrl", "qbPort", "radarrUrl", "radarrPort", "sonarrUrl", "sonarrPort"]) {
  el(id).addEventListener("input", updateApiLinks);
}

el("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await chrome.storage.local.set(collect());
  showOut("Saved.", "ok");
});

el("test").addEventListener("click", async () => {
  const settings = collect();
  showOut("Testing…");

  // Save first so the background worker and the content script agree on the
  // connection details.
  await chrome.storage.local.set(settings);

  const response = await send({ type: "qb:test", settings });

  if (!response.ok) {
    showOut(
      `${response.error}\n\nOpen the qBittorrent WebUI link in the qBittorrent section ` +
        "(Options → WebUI → API key) and check the key and port.",
      "err"
    );
    return;
  }

  const { version, categories } = response.result;
  showOut(
    `Connected to qBittorrent ${version}\n` +
      `Categories: ${categories.length ? categories.join(", ") : "(none)"}`,
    "ok"
  );
});

el("testRadarr").addEventListener("click", () => testArr("radarr"));
el("testSonarr").addEventListener("click", () => testArr("sonarr"));

load();
