# AGENTS.md — `plugin/` (ext.to → qBittorrent extension)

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
- `saved/` holds captured ext.to test pages; it is gitignored — leave it alone.
