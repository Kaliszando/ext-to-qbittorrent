# ext.to to qBittorrent Chromium plugin

Chromium extension for `ext.to`.

Sends magnet links to qBittorrent.
Adds movies and series to Radarr and Sonarr.

Built for a small self-hosted setup. No build step, no dependencies.

## Features

- Quick button next to every magnet on ext.to
- Category picker with pre-selected category when possible
- Green checkmark when a torrent is already in qBittorrent
- Inline add + monitor for Radarr and Sonarr
- Floating panel for all torrents on a page
- Manual paste field for missing magnets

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

## Use

- On any `ext.to` page, click the button next to a magnet.
- The dialog opens with that torrent only.
- Pick a category and press **Add**.
- If the torrent is already in qBittorrent, the dialog says so.
- The inline button turns green with a checkmark once the torrent is there.

Detail pages also have a bigger **qBittorrent** button next to the main magnet.
Related torrents at the bottom of detail pages get their own small buttons.

The floating button in the bottom-right corner opens all magnets on the page.
Use it on pages without magnet buttons, or paste a magnet manually.

If the page has a known movie or series, the dialog shows an **Add & monitor** button.
It adds the title to Radarr or Sonarr using the IDs scraped from the page.
Existing items are not changed.

## Notes

- Unpacked extension, meant for personal use.
- API keys are stored locally in the browser profile.
- Needs network access to your qBittorrent, Radarr and Sonarr.
- The UI uses a bundled open-source font; no external resources are loaded.

## Disclaimer

This project is for personal use only.
I do not condone or support piracy.
Use it only with content you have the right to access.

Technical details and internals: `AGENTS.md`
Roadmap and design notes: `PLAN.md`
