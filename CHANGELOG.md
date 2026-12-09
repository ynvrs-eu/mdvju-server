# Changelog

What changed in each release of the mdvju server. Upgrading: see [docs/upgrade.md](docs/upgrade.md).

## 1.3.0 (unreleased)

### Added

- An admin page in the browser, at `/admin`, off unless `ADMIN_UI=on`: pair a phone with a QR code, list and revoke devices, add, rename and remove note sources, and change the settings that are otherwise in `.env`. Changes apply without a restart. One admin password, set the first time with a setup code from the server's log; `scripts/admin-password.sh` resets it. See [docs/install.md](docs/install.md#10-the-admin-page).
- Settings saved on the admin page live in `secrets/settings.json`. A value set in `.env` always wins over it, so nothing changes for an existing install.
- Note sources can be a saved list of folders under `/sources`, each under a name of its own. Without a list, every folder under `/sources` is a source named after itself, as before.

### Changed

- `PUBLIC_URL` is no longer needed to start: without it the server can't make pairing links (`POST /pairing-codes` answers 409) until it's set.
- With neither a paired device nor `AUTH_TOKEN`, the server starts and answers every request for notes with 401, instead of exiting.
- `TRUST_PROXY=true` stops the server with a clear message instead of an error trace, and so does a value that trusts public addresses wholesale.

### Fixed

- `TRUST_PROXY=1` (a hop count) was read as the address `0.0.0.1`, so no proxy was trusted and every client behind the proxy shared one pairing rate limit. It now means one proxy.
- `CORS_ORIGIN` in `.env` that isn't one origin (`*`, a path) now gives a warning in the log; on the admin page it's refused.

## 1.2.0 (2026-12-09)

### Added

- Several note sources: every folder mounted under `/sources/<name>` is served next to the vault, and shows in the app as a top-level folder named `<name>`. Browsing, search, recent notes, ticks, home and favourites work in every source. Links and embedded files in a note are looked up in that note's own source only, once the app says which note a link is in; older apps look them up over every source, as before. See [docs/install.md](docs/install.md#9-several-note-sources).
- `GET /resolve` and `GET /resolve-embed` take an optional `note`, the path of the note the link is in.
- A task inside a callout (`> - [ ] text`) can be ticked from the app. Older apps don't offer it and work as before; a new app on an older server gets "the note changed" when ticking one.

### Changed

- The health check also fails when a note source is unreadable, or is empty after having notes at startup. A source that starts empty (a new folder) doesn't fail it.
- A tick is refused for a task-looking line inside a quote that the app doesn't show as a checkbox: in a plain quote, or in a code block inside a callout.

## 1.1.1 (2026-12-02)

### Added

- PDFs in the vault show in the app's file browser and its name search, so a PDF that isn't embedded in any note can be opened too. Older apps don't see them and work as before.
- Browsing a very large vault no longer holds the server up while it sorts the list.

### Changed

- The code in `shared/` (what the server and the mdvju app both use) is now under the MIT licence. The rest of the server stays AGPL-3.0.

## 1.1.0 (2026-11-23)

### Fixed

- Opening a link to a note created after the server started opens that note, not another note with the same name. The same for an embedded image or file added since.
- A note too large for the app to show can still be opened in another app: the server now sends the whole note for the app's "Open in another app".

### Changed

- The largest note the app shows is 5 MB, down from 25 MB, the same limit the app itself now uses. A larger note shows "This note is too large to show." with the option to open it in another app.

## 1.0.0 (2026-11-18)

The first public release.

### Added

- The mdvju server: serves a Markdown vault to the mdvju iPhone app, with an index of notes, links and aliases, per-phone pairing and tokens, task ticks written back, and home and favourites shared between phones.
- A Docker image for `linux/amd64` and `linux/arm64`, published to `ghcr.io/ynvrs-eu/mdvju-server` on every release.
- `docker-compose.yml` uses the published image; building from the checkout is still an option.
- An install guide ([docs/install.md](docs/install.md)) and an upgrade guide ([docs/upgrade.md](docs/upgrade.md)).
