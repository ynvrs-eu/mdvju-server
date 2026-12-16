# Installing the mdvju server

This guide takes you from an empty machine to a paired iPhone. You need:

- A machine that's always on and can read your vault folder (a NAS, a home server, a small rented server), on Linux, with **Docker** and the **docker compose** plugin. The image is built for `amd64` and `arm64` (so also a Raspberry Pi with a 64-bit OS).
- An **HTTPS** address for it that your phone can reach. **The app refuses plain `http://` addresses**, also on your home network. This guide covers two ways to get one: [Tailscale](#route-a-tailscale) (nothing exposed to the internet) and [Caddy with your own domain](#route-b-caddy-with-your-own-domain) (reachable from anywhere).
- mdvju on your iPhone.

## 1. Get the files

```bash
git clone https://github.com/ynvrs-eu/mdvju-server.git
cd mdvju-server
cp .env.example .env
```

The clone gives you `docker-compose.yml`, `.env.example` and the scripts in `scripts/` (pairing, devices, the watchdog). The server itself comes as a ready image, `ghcr.io/ynvrs-eu/mdvju-server`, which `docker compose` downloads. To build it from the checkout instead, see the comment at the top of `docker-compose.yml`.

## 2. The vault folder and its permissions

Set `VAULT_HOST_PATH` in `.env` to your vault's folder on this machine:

```
VAULT_HOST_PATH=/srv/notes
```

The server runs as **uid 1001, gid 1001** inside the container, and the folder is mounted at `/vault`.

- **Reading:** uid 1001 must be able to read every note and enter every folder. Notes that are world-readable (`644`, folders `755`) already are.
- **Writing:** ticking a task in the app rewrites that note, and home and favourites are kept in `.mdvju/state2.json` in the vault. For these the server needs write access to the notes and their folders. Without it everything else still works; ticks and favourites fail with an error in the app.

The server writes a note by putting a new file in its place, so it keeps the note's permissions and its **group**, and it refuses to write when it can't keep the group. So write access goes through a group: the notes must be group-writable, and their group must be one the container is in. Two ways:

**The vault's group is 1001.** If nothing else on the machine uses gid 1001, give the vault that group:

```bash
sudo chgrp -R 1001 /srv/notes
sudo chmod -R g+rwX /srv/notes
sudo find /srv/notes -type d -exec chmod g+s {} +   # new files keep the group
```

**Or add the vault's existing group to the container.** If the vault already belongs to a group (say gid 1500, `stat -c %g /srv/notes`) and is group-writable, create `docker-compose.override.yml` next to `docker-compose.yml`:

```yaml
services:
  server:
    group_add:
      - "1500"
```

Docker compose reads that file on its own.

A ticked note ends up owned by uid 1001 (its group and permissions stay the same). Whatever else writes the vault (Syncthing, git, you) must be in the same group, and should create files group-writable (umask `002`), or the server can't tick tasks in notes it creates.

Don't want the server to write at all? Add `read_only: true` to the vault mount in `docker-compose.yml`.

## 3. Configure `.env`

| Variable | Set it to |
|---|---|
| `VAULT_HOST_PATH` | The vault's folder (step 2). |
| `PUBLIC_URL` | The HTTPS address your phone reaches the server at, from the route you pick below, e.g. `https://notes.example.com`. It goes into pairing links, so it must be exact. Without it the server starts, but can't make pairing links. |
| `BIND_ADDRESS` | Leave it unset (`127.0.0.1`) when the proxy runs on this machine. Set it to this machine's LAN or Tailscale address only if the proxy runs on another machine. Never `0.0.0.0` on a machine with a public address. |
| `TRUST_PROXY` | See [TRUST_PROXY](#trust_proxy) below. |
| `ADMIN_UI` | `on` for the [admin page](#10-the-admin-page) in the browser. Off by default. |

`.env.example` explains the rest; you don't need them for a normal install. With the admin page on, `PUBLIC_URL`, `TRUST_PROXY` and the others can be set there instead (a value in `.env` always wins).

## 4. HTTPS

Pick one route. Both keep the server's own port on `127.0.0.1:3099`, reachable only from this machine.

### Route A: Tailscale

Your phone reaches the server over your tailnet, and Tailscale provides a real certificate for the machine's `*.ts.net` name. Nothing is opened to the internet. The phone needs the Tailscale app, connected, whenever you use mdvju.

1. Install Tailscale on the server machine and on the iPhone, in the same tailnet.
2. In the Tailscale admin console, under **DNS**, turn on **MagicDNS** and **HTTPS Certificates**.
3. On the server machine:

   ```bash
   sudo tailscale serve --bg 3099
   tailscale serve status        # shows the address, https://<machine>.<tailnet>.ts.net
   ```

   This serves `https://<machine>.<tailnet>.ts.net` to your tailnet only and passes it to `127.0.0.1:3099`. It stays on across reboots. To stop it: `sudo tailscale serve --https=443 off`.
4. In `.env`:

   ```
   PUBLIC_URL=https://<machine>.<tailnet>.ts.net
   TRUST_PROXY=uniquelocal
   ```

The first request to the address can take a few seconds while Tailscale gets the certificate. Note that the certificate puts the machine's `ts.net` name in the public Certificate Transparency logs.

**Instead of `tailscale serve`: Caddy with a Tailscale certificate.** If you already run Caddy on the machine, it gets the certificate for a `*.ts.net` name from Tailscale by itself:

```
<machine>.<tailnet>.ts.net {
    reverse_proxy 127.0.0.1:3099
}
```

Caddy running as its own user (`caddy`, as the official packages do) must be allowed to ask Tailscale for certificates: add `TS_PERMIT_CERT_UID=caddy` to tailscaled's environment (on Debian and Ubuntu, `/etc/default/tailscaled`) and restart tailscaled. `PUBLIC_URL` and `TRUST_PROXY` are the same as above.

### Route B: Caddy with your own domain

The server gets a name like `notes.example.com` with a Let's Encrypt certificate, and your phone reaches it from anywhere, without a VPN. [Caddy](https://caddyserver.com) gets and renews the certificate itself.

You need:

- A DNS record (`A`, and `AAAA` if you have IPv6) for `notes.example.com` pointing at this machine's public address.
- Ports **80 and 443** reachable from the internet (forwarded on your router, open in the firewall). Let's Encrypt checks the name on one of them. Port 3099 stays closed.

Caddy can run on the machine itself or in Docker, next to the server. Either works; they differ in `TRUST_PROXY` only.

**Caddy on the machine** (installed from your distribution or [caddyserver.com](https://caddyserver.com/docs/install)). In `/etc/caddy/Caddyfile`:

```
notes.example.com {
    reverse_proxy 127.0.0.1:3099
}
```

Then `sudo systemctl reload caddy`.

**Caddy in Docker**, in the same compose project. Create `Caddyfile` next to `docker-compose.yml`:

```
notes.example.com {
    reverse_proxy server:3099
}
```

and `docker-compose.override.yml` (or add the `caddy` service to the one you made in step 2):

```yaml
services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config

volumes:
  caddy_data:
  caddy_config:
```

`caddy_data` holds the certificates: keep it, or Caddy asks Let's Encrypt again on every start and runs into its rate limits.

In `.env`, for either:

```
PUBLIC_URL=https://notes.example.com
TRUST_PROXY=uniquelocal
```

### TRUST_PROXY

Behind a proxy, every request reaches the server from the proxy. `TRUST_PROXY` tells it which address that is, so it takes the phone's real address from the proxy's `X-Forwarded-For` header. The server needs that for the limits on wrong guesses: 10 wrong pairing codes per address an hour, and 10 wrong admin passwords per address in 15 minutes. Unset, every phone looks like the proxy and shares one limit; too wide, a client can fake the header and dodge the limit.

| The proxy runs | It reaches the server from | Set |
|---|---|---|
| On this machine (Caddy, `tailscale serve`, nginx), to `127.0.0.1:3099` | Docker's network gateway, e.g. `172.18.0.1`, **not** `127.0.0.1` | `uniquelocal` |
| In Docker, in the same compose project | Its container address, e.g. `172.18.0.3` | `uniquelocal` |
| On another machine, with `BIND_ADDRESS` set | That machine's address | That address, e.g. `192.168.1.20` |

A hop count works too: `1` trusts exactly one proxy in front, whatever its address. A setting that trusts public addresses wholesale (like `0.0.0.0/1,128.0.0.0/1`) is refused, because any client could then fake its address.

`uniquelocal` trusts any private address (`10.x`, `172.16-31.x`, `192.168.x`, `fc00::/7`). That's safe while the port is bound to `127.0.0.1`, because then only this machine reaches it. `loopback` does **not** work for a proxy on the same machine: Docker hands the request on from its gateway address. For the strictest setting, use that exact gateway address instead of `uniquelocal`:

```bash
docker network inspect mdvju-server_default --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'
```

(The network is named after the folder you cloned into; `docker network ls` lists them.)

### Other proxies

Not covered step by step, but any reverse proxy with a certificate the iPhone trusts works.

- **nginx:** `proxy_pass http://127.0.0.1:3099;` with `proxy_set_header Host $host;` and `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, and a certificate from certbot or similar. `TRUST_PROXY` as in the table.
- **Traefik:** a router for the name with a `certResolver`, to a service at `http://server:3099` (Traefik in the same compose project) or `http://127.0.0.1:3099`. Traefik sets `X-Forwarded-For` itself.

## 5. Start the server and pair your phone

Create the folder for the device registry. It belongs to the container's user only: a host user who could write it could add their own device.

```bash
sudo install -d -m 700 -o 1001 -g 1001 secrets
```

There are two ways to pair the first phone: with a script on the server (below), or from the [admin page](#10-the-admin-page) in a browser, if you turn it on.

Pair the first phone. This downloads the image the first time, creates `secrets/devices.json` and prints a pairing link and its QR code:

```bash
scripts/pair-device.sh "My iPhone"
```

Start the server within the 10 minutes the link is valid (or run `pair-device.sh` again later):

```bash
docker compose up -d
docker compose ps                     # the server's state turns "healthy" within a minute
curl https://notes.example.com/health # {"ok":true}
```

Until a device is paired (or `AUTH_TOKEN` is set), the server answers every request for notes with "unauthorized": it never serves notes without a credential. The log says `no devices yet`.

On the iPhone:

1. Open Settings › **Notes Source**, choose **Server**, and tap **Set up server / pair**. (On first launch, the same screen is called **Connect to your vault**.)
2. Open the pairing link, or tap the QR-code button next to the link field and scan the code from the terminal.
3. Confirm "Pair with *your server's address*?".

A pairing link works once, for 10 minutes. The code sits after the `#`, so it never reaches a web server or a link previewer. If `ots-cli` is installed, the script also prints a one-time link to send instead of the pairing link itself.

## 6. Devices

Each phone has its own token, which you can revoke on its own.

**From the app:** on a paired phone, Settings › Notes Source › **Add a device** shows a QR code and link for the next phone. **Paired devices** lists them all, and **Revoke** cuts one off.

**In a browser:** the [admin page](#10-the-admin-page) lists the devices, revokes them and makes pairing codes.

**On the server:**

```bash
scripts/devices.sh list           # id, name, paired, last seen, status
scripts/devices.sh revoke <id>    # its token stops working on the next request
scripts/devices.sh rotate <id>    # revoke, then a new pairing link for the same name
scripts/pair-device.sh "iPad"     # another device
```

The scripts change `secrets/devices.json` in a one-off container of the server's image, so they work on a running server without a restart. Tokens and pairing codes are stored only as SHA-256 hashes.

## 7. Keep it running

`restart: unless-stopped` restarts the server when it exits, but Docker doesn't restart a container whose healthcheck fails (for example when a network share under the vault went stale). `scripts/restart-if-unhealthy.sh` does, from cron:

```
*/5 * * * * /path/to/mdvju-server/scripts/restart-if-unhealthy.sh >> /var/tmp/mdvju-watchdog.log 2>&1
```

Updating: see [upgrade.md](upgrade.md).

## 8. Backups

Back up the **`secrets/`** folder: `devices.json` (the paired devices), the server's own secret, and, with the admin page on, `settings.json` (what you set there) and `admin.json` (the admin password's hash). Lose it and every phone has to pair again. It's readable by uid 1001 only, so copy it with sudo, and keep the copy as private as the original:

```bash
sudo tar -C /path/to/mdvju-server -czf mdvju-secrets-$(date +%F).tar.gz secrets
```

To restore, unpack it into the checkout and check it's still owned by 1001 with `0700` on the folder and `0600` on the files.

Also worth keeping: `.env` (and `docker-compose.override.yml` and `Caddyfile` if you made them). Home and favourites live in the vault (`.mdvju/state2.json`), so they're backed up with it.

## 9. Note sources

Every folder of notes the server serves is a **source**: the vault (`VAULT_ROOT`, `/vault` in Docker) is always one, and you can add more, each its own folder on the host (another Obsidian vault, a shared work folder). You browse, search, open, tick and favourite in every source alike.

- **One source** (the vault alone, the usual case): the app shows the vault's folders directly, exactly as before there were sources.
- **Two or more:** the app shows the sources at the top, each under its name, with an ⓘ for where it comes from, how many notes it has and when one last changed. Inside a source you see its own folders.

Each extra source is one volume, mounted at `/sources/<folder>`. For example, in `docker-compose.override.yml` (or uncomment the example in `docker-compose.yml`):

```yaml
services:
  server:
    volumes:
      - type: bind
        source: /srv/work-notes
        target: /sources/Work
        bind:
          propagation: rslave
```

Then `docker compose up -d`. To remove a source, remove its volume and run `docker compose up -d` again. (Or manage them on the [admin page](#managing-sources-from-the-admin-page).)

### Ids and names

Every source has an **id** and a **name**:

- The **name** is what the app shows. Change it whenever you like (admin page); nothing else changes.
- The **id** is used in links, in home and favourites, and, with two or more sources, at the start of every note's path (`Work/Plans/Q1.md`). It never changes once it's set, so renaming or reordering sources never breaks a link or a favourite.

Where they come from:

- **The vault:** its folder's name, so `vault` in Docker (the container sees `/vault`). Set `VAULT_NAME` in `.env` for another one, **before** you add a second source: changing it later changes the vault's id (see below).
- **A folder under `/sources`:** the folder's name.
- **The same name twice** (a folder under `/sources` called `vault`): the first keeps it, a later one is numbered: id `vault-2`, name `vault 2`.

Without the admin page, the ids are worked out again from the folder names at every start. So an id changes if you rename a source's folder on the host, change `VAULT_NAME`, or add a folder whose name collides with an earlier one and so takes its number. Favourites in a source whose id changed are hidden (never deleted) and come back if you change it back. Every start logs the ids, so you can check: `sources: vault=/vault (main), Work=/sources/Work, vault-2=/sources/vault`. **The first change on the admin page saves the list with its ids, and from then on they're fixed**, whatever happens to the folders.

### When a second source is added

With one source, note paths have no prefix (`Plans/Q1.md`). Adding a second source puts the source's id in front of every path, the vault's too (`vault/Plans/Q1.md`). The server takes care of what it keeps:

- **Home and favourites** are stored with the source's id whatever the number of sources (`.mdvju/state2.json` in the vault), so they move along by themselves, and back again if you go back to one source.
- **Links** shared before (`mdvju.app/open#file=Plans/Q1`) keep working: a link that doesn't say which source it's for is looked up in the vault first, then in the other sources in order.
- **The app** moves its own recent notes and last opened note along when it sees the change. An app older than 1.4 keeps working, but shows the source ids as folders at the top, and loses its recent notes and last opened note in the vault once.

### Details

- **Permissions:** the same as for the vault ([step 2](#2-the-vault-folder-and-its-permissions)): uid 1001 must read it, and write to it for ticks. Add `read_only: true` to a source's volume for one the server only reads.
- **Folder names:** any name that doesn't start with `.`. A folder starting with `.` is skipped, with a warning in the log.
- **No clash with the vault's own folders:** with two or more sources the top level is the sources only, so a vault folder named like a source is simply `vault/Work`, next to the source `Work`.
- **Links stay within their source.** A `[[link]]` or an embedded image in a note finds only notes and files in that note's own source, the way an Obsidian vault is closed. A link from the vault never opens a note in `Work`, and the other way round.
- **Home and favourites** are kept in the vault's `.mdvju/state2.json`, for every source. A server before 1.3 keeps them in `.mdvju/state.json`, which 1.3 reads once and never writes (see [upgrading](upgrade.md#from-12-to-13-sources)).
- **Health:** the health check fails when any source is unreadable, or when a source that had notes at startup is empty (a stale network share shows up as an empty folder). Either restarts the whole server ([step 7](#7-keep-it-running)), the vault included. A source that is empty when the server starts (a new folder) doesn't fail it; the log warns about it.
- **Mounted late:** the server finds its sources when it starts. A share mounted after that (a slow NFS mount) is picked up on the next restart, or when it's added on the admin page; the log says `sources: no sources found in /sources` when there were none.
- **Not inside the vault:** don't mount a source inside the vault's folder, or the vault inside a source: its notes would be indexed twice. The log warns about it.
- Every paired device sees every source, and its name, note count and last change. Different people with different notes still need a server each (below).

### Managing sources from the admin page

The [admin page](#10-the-admin-page) lists every source, the vault included, and adds, renames, reorders and removes them without a restart. It can only choose among folders the container already sees under `/sources`: a web page can't add a Docker volume. So for sources managed there, mount one **parent folder** instead of one volume per source:

```yaml
services:
  server:
    volumes:
      - type: bind
        source: /srv/notes          # every folder in it can become a source
        target: /sources
        bind:
          propagation: rslave
```

Every folder in `/srv/notes` is then offered on the Sources page. Volumes mounted one by one at `/sources/<folder>` keep working and show up there too.

- **Until the first change** on the page, the sources are the vault and every folder under `/sources`, with ids from their folder names, as without the admin page. The first change saves the list, with the ids, in `secrets/settings.json`; from then on only the sources on the list are served, and their ids are fixed.
- **Adding** shows the id the source will get before it's saved. The id comes from the name you give it, numbered if it's taken.
- **Renaming** changes only the name the app shows; a device shows it after it refreshes. The id can't be changed: to get another id, remove the source and add it again (its favourites then stay with the old id, hidden).
- **↑ / ↓** change the order the app shows the sources in.
- **Removing** takes it off the list; no file is touched. Favourites in it are kept and come back if you add it again with the same id.
- **The vault** can be renamed and moved, not removed: it's the `/vault` volume in `docker-compose.yml`.
- **Still needs `docker-compose.yml`:** a folder outside the parent (another disk, a new network share), and a source the server may only read (`read_only: true` on its volume).

## 10. The admin page

A small web page on the server, at `https://<your address>/admin`, for what the scripts do: pairing a phone (with a QR code), revoking devices, managing [note sources](#managing-sources-from-the-admin-page) and changing the settings that are otherwise in `.env`. Changes apply at once, without a restart. It's **off** unless you turn it on, because whoever signs in to it can pair a device and so read every note.

### Turning it on

In `.env`:

```
ADMIN_UI=on
```

then `docker compose up -d`. Without it, `/admin` answers "not found".

### First sign-in

The page has one admin password, which you set the first time. To make sure it's you and not someone who found the server first, setting it needs a **setup code** from the server's log:

```bash
docker compose logs server | grep "setup code"
```

Open `https://<your address>/admin`, enter the code and choose a password (at least 12 characters). The code is new on every start until a password is set. The same page asks for `PUBLIC_URL` if `.env` doesn't set it, suggesting the address you opened the page at.

The page works only over HTTPS (through your proxy) or on `http://localhost`: the sign-in cookie is HTTPS-only, like the app. Open it at the same address as `PUBLIC_URL`; forms sent from another address are refused. For the same reason the page won't save a `PUBLIC_URL` other than the address it's open at, unless you tick that you'll use the page there from then on.

### Settings: `.env` wins

The Settings page edits `PUBLIC_URL`, `TRUST_PROXY`, `CORS_ORIGIN`, `AUTH_TOKEN` and the demo settings, and saves them in `secrets/settings.json`. A value set in `.env` always wins and is shown locked there; to manage it from the page, delete its line from `.env` and run `docker compose up -d`. `VAULT_HOST_PATH`, `BIND_ADDRESS` and `ADMIN_UI` stay in `.env`.

### A forgotten password

On the server:

```bash
scripts/admin-password.sh
```

It asks for the new password twice (it never goes on a command line), writes it, signs out every browser, and lifts any limit on wrong passwords. It also works before the first sign-in, if you'd rather not set the password in a browser.

### Keeping it off the internet

On [Route B](#route-b-caddy-with-your-own-domain) the admin page is as public as the server. It's protected (the setup code, a slow password hash, limits on wrong passwords, cookies that other sites can't use), but you can also let only your home network or tailnet reach it. In the Caddyfile:

```
notes.example.com {
    @admin {
        path /admin /admin/*
        not remote_ip private_ranges 100.64.0.0/10
    }
    respond @admin 403
    reverse_proxy 127.0.0.1:3099
}
```

`private_ranges` covers home networks and `100.64.0.0/10` Tailscale; the app keeps working from anywhere. With `tailscale serve` (Route A) only your tailnet reaches the server anyway.

## Troubleshooting

Start with the server's log and state:

```bash
docker compose ps
docker compose logs --tail 50 server
```

**The app says it can't reach the server.**

- Open `https://<your address>/health` in Safari on the iPhone. `{"ok":true}` means the server and proxy are fine and the problem is the address in the app; an error page means the network or the proxy.
- Tailscale: is the Tailscale app on the phone connected? Does `tailscale serve status` still show the address?
- Own domain: does the name resolve to your public address, also from mobile data? Are ports 80 and 443 forwarded? Look at Caddy's log (`journalctl -u caddy`, or `docker compose logs caddy`).
- `{"error":"vault is empty or unreadable"}` (503): the server can't see the vault: see "Permission denied" below.
- The address the app uses comes from `PUBLIC_URL` at pairing time. If it was wrong, fix `.env` (and run `docker compose up -d`) or the admin page's Settings, and pair again.

**The admin page doesn't keep me signed in, or says a form was refused.** Open it over HTTPS at the address in `PUBLIC_URL`, not at the server's LAN address or port. After 10 wrong passwords from one address, sign-in from it is refused for 15 minutes. After 100 from anywhere within an hour (the log says so), an address that got one wrong in that hour waits for the hour to pass; one that didn't still gets in. `scripts/admin-password.sh` lifts both limits.

**Every admin form is refused after changing the server's address.** The page accepts forms only from the address in `PUBLIC_URL`. If it was saved wrong (http instead of https, a typo), set the right one in `.env`, which wins over the page, and run `docker compose up -d`; then open the page at that address. Or remove the `publicUrl` line from `secrets/settings.json` (it belongs to uid 1001, so with `sudo`) and run `docker compose restart server`.

**The pairing link expired, or "invalid or expired pairing code".** A link works once, for 10 minutes. Run `scripts/pair-device.sh "My iPhone"` again for a new one. After 10 wrong codes from one address in an hour, pairing from that address is refused for the rest of the hour; if that happens to a phone that never tried a wrong code, check `TRUST_PROXY`.

**Certificate errors.** The iPhone accepts only certificates it trusts, so a self-signed certificate, Caddy's `tls internal` or your own CA won't work. For Tailscale, check that HTTPS Certificates is on in the admin console. For your own domain, Caddy's log says why Let's Encrypt refused (usually port 80 or 443 not reachable, or DNS pointing elsewhere). The address in `PUBLIC_URL` must be exactly the name on the certificate.

**Permission denied on the vault.** Check what the container sees:

```bash
docker compose exec server ls /vault                        # reading
docker compose exec server sh -c 'test -w /vault && echo writable'
docker compose exec server id                               # uid 1001 and the groups it has
```

- The health check fails, or notes are missing: uid 1001 can't read the folder or some of its notes. See [step 2](#2-the-vault-folder-and-its-permissions).
- Ticks fail with "failed to write file", or favourites with "failed to update state": the note isn't group-writable, or its group isn't one of the container's groups (`id` above). Fix the group (step 2), or add it with `group_add`.
- A vault on NFS or SMB: the share's own permission mapping applies (for example `root_squash` or a fixed SMB owner), so check from inside the container as above.
- On a host with SELinux (Fedora, RHEL), the bind mount needs a label: add `selinux: z` under `bind:` for the vault mount.

## What's not supported

- **Plain HTTP.** The app connects only over HTTPS.
- **OIDC, SSO or user accounts.** Access is per device: a pairing link gives a device its own token.
- **Several users with different vaults.** Every paired device sees everything the server serves (except dot-folders). For several vaults of your own, add them as [note sources](#9-note-sources). For another person's notes, run a second copy of the server on another port and address.
