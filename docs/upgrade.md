# Upgrading the mdvju server

## Which versions you get

Each release is published as `ghcr.io/ynvrs-eu/mdvju-server` with these tags:

| Tag | Follows |
|---|---|
| `1.2.3` | Exactly that release. |
| `1.2` | The latest `1.2.x` (fixes only). |
| `1` | The latest `1.x`. This is what `docker-compose.yml` uses. |
| `latest` | The latest release, whatever its major version. |

A new major version (`2.x`) can need changes on your side, so `1` never moves to it on its own. [CHANGELOG.md](../CHANGELOG.md) says what changed in each release and what, if anything, you have to do.

## Update

In the folder you cloned:

```bash
git pull                 # the latest docker-compose.yml, scripts and docs
docker compose pull      # the latest image for the tag in use
docker compose up -d     # replaces the container; a few seconds offline
```

Then check it:

```bash
docker compose ps                     # "healthy" within a minute
curl https://notes.example.com/health # {"ok":true}
```

The version running:

```bash
docker inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' $(docker compose ps -q server)
```

If you build the image yourself (the `build:` option in `docker-compose.yml`): `git pull`, then `docker compose up -d --build`.

## What's kept

Everything that matters lives outside the container, so an update keeps it:

- **Paired devices and the server's secret**, in `secrets/`. Phones stay paired; nobody pairs again.
- **The vault**, untouched, including home and favourites (`.mdvju/state2.json`; before 1.3, `.mdvju/state.json`).
- **Your settings**, in `.env` and `docker-compose.override.yml`, and what you set on the [admin page](install.md#10-the-admin-page), in `secrets/settings.json` (its password in `secrets/admin.json`).

The container itself holds nothing: its filesystem is read-only.

## `.env` and the admin page

From 1.3.0 the settings in `.env` can also be set on the admin page (`ADMIN_UI=on`). A value in `.env` always wins over the page, so an update changes nothing for an existing install, and nothing is needed to upgrade from 1.2. To manage a setting from the page instead, delete its line from `.env` and run `docker compose up -d`.

Two things start differently from 1.3.0: the server starts without `PUBLIC_URL` (it just can't make pairing links until it's set), and with no paired device and no `AUTH_TOKEN` it starts and refuses every request for notes, where it used to exit.

## From 1.2 to 1.3: sources

1.3 serves every folder of notes as a **source** (the vault included), each with an id and a name ([install.md, step 9](install.md#9-note-sources)). Nothing is needed to upgrade:

- **The vault alone** (no folders under `/sources`): nothing changes in the app. Paths, links and home and favourites stay as they were.
- **With extra sources:** the app shows the sources at the top level instead of mixing them in with the vault's own folders. Paths in a source stay as they were (`Work/Plans/Q1.md`: the source's id is its folder's name, as its name was in 1.2), and the vault's own paths gain `vault/` in front. A vault folder that a source of the same name used to hide is visible again, as `vault/<name>`.
- **Home and favourites** move to `.mdvju/state2.json`, which 1.3 makes from `.mdvju/state.json` the first time it starts. `state.json` is left exactly as it was and never written again, so a 1.2 server on the same vault (a second server, a synced copy, or going back to 1.2) keeps reading it. Changes made on 1.3 aren't in it, and changes a 1.2 server makes in it afterwards aren't taken over by 1.3. **Have every source mounted the first time 1.3 starts:** 1.2's paths are matched to sources by their folder names then, once and for good. A source on the admin page's list that isn't there yet makes the server wait (it says so in the log) and copy them on the first start with every source there; a folder simply missing from `/sources` can't be known about, so its paths would count as the vault's.
- **Links** shared before (`mdvju.app/open#file=...`) keep working: one that doesn't name its source is looked up in the vault first.
- **Apps before 1.4** keep working against a server with extra sources, but show the source ids as folders at the top, and lose their recent notes and last opened note in the vault once. Update the app first if you can; with the vault alone, the order doesn't matter.
- **Ids are set by folder names** until you change something on the admin page, which saves them. Set `VAULT_NAME` only before adding a second source ([Ids and names](install.md#ids-and-names)).

## Staying on one version, and going back

To update only when you choose, pin an exact version in `docker-compose.override.yml` rather than in `docker-compose.yml` (so `git pull` never conflicts with your change):

```yaml
services:
  server:
    image: ghcr.io/ynvrs-eu/mdvju-server:1.0.0
```

and run `docker compose up -d`. Going back after an update that went wrong works the same way: pin the previous version and `docker compose up -d`. Going back from 1.3 to 1.2 needs nothing else: 1.2 reads its own `.mdvju/state.json`, as it was when 1.3 first started.
