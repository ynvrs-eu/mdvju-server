# Changelog

What changed in each release of the mdvju server. Upgrading: see [docs/upgrade.md](docs/upgrade.md).

## 1.3.0 (unreleased)

### Added

- An admin page in the browser, at `/admin`, off unless `ADMIN_UI=on`: pair a phone with a QR code, list and revoke devices, add, rename, reorder and remove note sources, and change the settings that are otherwise in `.env`. Changes apply without a restart. One admin password, set the first time with a setup code from the server's log; `scripts/admin-password.sh` resets it. See [docs/install.md](docs/install.md#10-the-admin-page).
- Settings saved on the admin page live in `secrets/settings.json`. A value set in `.env` always wins over it, so nothing changes for an existing install.
- Every folder of notes the server serves is a **source**, the vault included, with an id (used in paths and links, never changed) and a name (what the app shows). The admin page saves the list in `secrets/settings.json`; without a list, the sources are the vault and every folder under `/sources`, with ids and names from their folder names. See [docs/install.md](docs/install.md#9-note-sources).
- `GET /sources`: the sources in order, whether paths are prefixed, and the vault's id; per source its id, name, type, where it comes from, note count and last change. A server without it (1.2) is one source.
- `/resolve` and `/resolve-embed` take an optional `source=<id>`, for a link that names its source. An id this server doesn't serve is only a hint: the link is resolved as one without `source`, and the answer says `sourceMatched: false`.
- `VAULT_NAME` (optional): the vault's name and id. Default: its folder's name, `vault` in Docker.
- Every start logs each source's id and folder.

### Changed

- **With two or more sources, the top level is the list of sources**, and every path starts with its source's id: `Work/A.md` stays as it was, the vault's own paths gain `vault/`. Extra sources no longer sit among the vault's folders, so no vault folder is hidden behind a source of the same name any more. With the vault alone, nothing changes. See [docs/upgrade.md](docs/upgrade.md#from-12-to-13-sources).
- **Home and favourites move to `.mdvju/state2.json`**, made once from `.mdvju/state.json`, which is never written again: a 1.2 server on the same vault, or going back to 1.2, still finds its own file as it was. 1.2's paths are matched to sources by folder name; while a listed source is missing, the copy waits. A change another server made to `state2.json` meanwhile is a 409, not overwritten.
- Env-only sources: a folder whose name can't be an id (over 60 characters, a trailing space, `\`, a control character) is skipped with a warning.
- A link that doesn't say which source it's for is looked up in the vault first, then in the other sources in order. A link whose first folder is a source's id (`Work/Plan`) is tried both as the vault's folder and as that source; if both exist, the vault's wins.
- A tick in a read-only source is refused with 403. No source type is read-only yet.
- `PUBLIC_URL` is no longer needed to start: without it the server can't make pairing links (`POST /pairing-codes` answers 409) until it's set.
- With neither a paired device nor `AUTH_TOKEN`, the server starts and answers every request for notes with 401, instead of exiting.
- `TRUST_PROXY=true` stops the server with a clear message instead of an error trace, and so does a value that trusts public addresses wholesale.

### Fixed

- `TRUST_PROXY=1` (a hop count) was read as the address `0.0.0.1`, so no proxy was trusted and every client behind the proxy shared one pairing rate limit. It now means one proxy.
- `CORS_ORIGIN` in `.env` that isn't one origin (`*`, a path) now gives a warning in the log; on the admin page it's refused.

## 1.2.0 (2026-12-09)

### Added

- Several note sources: every folder mounted under `/sources/<name>` is served next to the vault, and shows in the app as a top-level folder named `<name>`. Browsing, search, recent notes, ticks, home and favourites work in every source. Links and embedded files in a note are looked up in that note's own source only, once the app says which note a link is in; older apps look them up over every source, as before. See [docs/install.md](docs/install.md#9-note-sources).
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
