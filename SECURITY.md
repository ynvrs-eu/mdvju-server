# Security

The mdvju server holds the keys to someone's notes, so security reports are very welcome.

## Reporting a vulnerability

Email **security@mdvju.app**. Please don't open a public issue for a vulnerability. The full disclosure policy, including what we promise and safe harbour for good-faith research, is at [mdvju.app/security](https://mdvju.app/security); this file adds what's in scope for the server.

Include what you found, how to reproduce it (a request, a vault layout, a script), the version or commit, and what an attacker gains. You'll get a reply, and a fix goes into a release as soon as it's ready. Tell me if you'd like to be credited.

## Scope

In scope:

- The admin page (`/admin`, with `ADMIN_UI=on`): its setup code, password, sessions, CSRF and rate limits, and anything it lets a signed-out visitor do.
- The server in this repository: authentication, pairing and device tokens, path handling (reading or writing outside the vault, dot-folders, symlinks), the write path (ticks, home and favourites), and denial-of-service bugs: one client crashing the server or exhausting it with a crafted request or note. Find and test these on your own server.
- The Docker image and the example `docker-compose.yml`.
- The scripts in `scripts/`.

Known limits, by design:

- **Admin page before `PUBLIC_URL` is set.** Until then its forms are checked against the request's own `Host` (the scheme isn't known behind a proxy without `TRUST_PROXY`). A page using DNS rebinding could make a visitor's browser send setup codes to a server that has no admin password yet. It learns nothing without the code (128 bits), and the attempts are rate-limited. Setting `PUBLIC_URL` in `.env` before turning the admin page on closes this.

Not in scope:

- Your reverse proxy, TLS setup or host.
- Attacking servers we run (mdvju.app, demo.mdvju.app) with floods or load tests.
- A vault or source you've chosen to serve: the server shows paired devices everything in it except dot-folders. That includes `GET /sources`, which gives every paired device each source's name and id, where it comes from (as the admin described it, never a path on the server), its note count and the time a note in it last changed.
- The mdvju iPhone app: it's covered by the same policy, but tracked separately from this repository.

## Supported versions

Only the latest release gets security fixes. Updating: see [docs/upgrade.md](docs/upgrade.md).
