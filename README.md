# Extremio — ext.to + Stremio to qBittorrent

Chromium extension for `ext.to` and the Stremio web app (`web.stremio.com`).

Sends torrent magnet links to qBittorrent and adds movies and series to Radarr
and Sonarr. Both sites share the same settings and library folders.

Built for a small self-hosted setup. No build step, no dependencies.

## Features

- Quick button next to torrents on ext.to and Stremio stream rows
- Category picker with a pre-selected category when possible
- Green checkmark when a torrent is already in qBittorrent
- Inline add + monitor for Radarr and Sonarr
- Same Radarr/Sonarr config and anime folder for both sites
- Floating panel with page torrents and a manual magnet field
- Stremio support is torrent-only; trailers and HTTP/debrid streams are ignored

## Install

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this `plugin/` folder
5. Open the extension settings

The settings page opens on first install.
You can reopen it from the toolbar icon or the gear in the page dialog.

## Setup

1. Open the extension settings.
2. Fill in qBittorrent URL, port and API key.
3. Click **Test** to check the connection.
4. Fill in Radarr URL, port and API key.
5. Click **Test Radarr** and pick a quality profile and root folder.
6. Do the same for Sonarr.
7. Click **Save**.

API keys must be created in the service settings first.
Each section has a link that opens the right settings page.

## Use on ext.to

- On any `ext.to` page, click the button next to a magnet.
- The dialog opens with that torrent only.
- Pick a category and press **Add**.
- If the torrent is already in qBittorrent, the dialog says so.
- The inline button turns green with a checkmark once the torrent is there.

Detail pages also have a bigger **qBittorrent** button next to the main magnet.
Related torrents at the bottom of detail pages get their own small buttons.

## Use on Stremio

- Open a movie or series on `web.stremio.com`.
- Torrent streams in the stream list get a small **qB** button.
- The magnet name uses the torrent name shown in Stremio, with the movie or
  series title prepended if it is missing (for example `Title - Polskie filmy
  44`). Pasted magnets are unchanged.
- Click it, pick a category and press **Add**.
- Only streams with a torrent info-hash get a button.
- While a video is playing, the floating button is hidden and a **qB** button
  appears in the player's bottom controls, just left of picture-in-picture.
  It opens the panel with the playing torrent ready to add.
- Outside the player, the floating button lists torrents on the current page
  and accepts a pasted magnet.

On detail pages and in the player dialog it also offers **Add & monitor** in
Radarr or Sonarr. It uses the same configured URLs, quality profiles and root
folders as ext.to.
Anime series are detected automatically and go to the Sonarr anime type/folder;
standard series go to the series folder.

## Common

The floating button in the bottom-right corner opens all torrents on the page.
Use it on pages without inline buttons, or paste a magnet manually.

If the page has a known movie or series, the dialog shows an **Add & monitor**
button. It adds the title to Radarr or Sonarr using the page IDs and existing
settings. Existing items are not changed.

## Notes

- Unpacked extension, meant for personal use.
- API keys are stored locally in the browser profile.
- Needs network access to your qBittorrent, Radarr and Sonarr.
- Stremio metadata (title, year, IDs, anime detection) is read from Cinemeta.
- The UI uses a bundled open-source font; no external resources are loaded.

## Disclaimer

This project is for personal use only.
I do not condone or support piracy.
Use it only with content you have the right to access.

Technical details and internals: `AGENTS.md`
Roadmap and design notes: `PLAN.md`
