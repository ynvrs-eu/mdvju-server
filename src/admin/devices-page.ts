import type { Request, Response, Router } from "express";
import qrcode from "qrcode-generator";
import { buildPairLink } from "../../shared/pair-link";
import { cleanDeviceName, PAIRING_CODE_TTL_MS, type Device } from "../devices";
import { html, raw } from "./html";
import { csrfField } from "./layout";
import { asyncHandler, field, sendSignedIn, signedIn, type AdminContext } from "./router";

/**
 * The Devices page (/admin): the paired devices, revoking one (with a
 * confirmation page), and new pairing codes. It calls the device registry
 * directly, no API round trip. Codes made here are the server's own
 * (createdBy "cli"), so the app shows "Paired on the server". Nothing
 * here ever shows a token or a hash: the registry has only hashes, and
 * the page shows none of them.
 */

/** "2026-12-09 10:00 UTC", or a dash. */
export function when(iso: string | null): string {
  if (!iso) return "–";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "–" : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function pairedBy(d: Device, all: Device[]): string {
  if (d.pairedBy === null) return "unknown";
  if (d.pairedBy === "cli") return "the server";
  return all.find((x) => x.id === d.pairedBy)?.name ?? "a removed device";
}

const NOTICES: Record<string, string> = { revoked: "Device revoked. Its next request is refused." };

export function devicesPages(router: Router, ctx: AdminContext): void {
  const { devices } = ctx.runtime;

  router.get("/", (req: Request, res: Response) => {
    const csrf = signedIn(res).session.csrf;
    const all = devices.list();
    const showRevoked = req.query.revoked === "1";
    const shown = all.filter((d) => showRevoked || d.revokedAt === null);
    const publicUrl = ctx.runtime.config().publicUrl;
    const rows = shown.map(
      (d) => html`<tr><td>${d.name}${d.demo ? html` <span class="tag">demo</span>` : ""}</td><td>${when(d.createdAt)}</td><td>${when(d.lastSeenAt)}</td>
<td>${pairedBy(d, all)}</td><td>${d.revokedAt === null ? html`<a href="/admin/devices/${encodeURIComponent(d.id)}/revoke">Revoke…</a>` : html`revoked ${when(d.revokedAt)}`}</td></tr>`,
    );
    sendSignedIn(res, 200, {
      title: "Devices",
      section: "devices",
      notice: NOTICES[String(req.query.done)] ?? null,
      body: html`<h2>Pair a new device</h2>
${
  publicUrl
    ? html`<form method="post" action="/admin/pairing-code" class="stack">${csrfField(csrf)}
<label>Name <small>optional; the device may send its own</small><input type="text" name="name" maxlength="60" autocomplete="off"></label>
<div><button>New pairing code</button></div></form>`
    : html`<p class="error">Set the server's address (PUBLIC_URL) in <a href="/admin/settings">Settings</a> first: it goes into pairing links.</p>`
}
<h2>${showRevoked ? "All devices" : "Paired devices"}</h2>
${
  shown.length === 0
    ? html`<p class="muted">No ${showRevoked ? "" : "active "}devices yet.</p>`
    : html`<div class="table"><table><thead><tr><th>Name</th><th>Paired</th><th>Last seen</th><th>Paired by</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
}
<p>${showRevoked ? html`<a href="/admin">Hide revoked devices</a>` : html`<a href="/admin?revoked=1">Show revoked devices</a>`}</p>`,
    });
  });

  router.post(
    "/pairing-code",
    asyncHandler(async (req: Request, res: Response) => {
      const publicUrl = ctx.runtime.config().publicUrl;
      if (!publicUrl) {
        sendSignedIn(res, 409, { title: "No server address", section: "devices", body: html`<p>Set PUBLIC_URL in <a href="/admin/settings">Settings</a> first.</p>` });
        return;
      }
      const name = cleanDeviceName(field(req, "name")) || null;
      const { code, expiresAt } = await devices.createPairingCode(name, "cli");
      const link = buildPairLink({ code, backend: publicUrl.replace(/\/+$/, ""), name });
      const qr = qrcode(0, "M");
      qr.addData(link);
      qr.make();
      ctx.log(`admin: pairing code made${name ? ` for "${name}"` : ""}, valid until ${expiresAt}`);
      sendSignedIn(res, 200, {
        title: "Pairing code",
        section: "devices",
        body: html`<p>Scan this with the new device's camera, or open the link on it. It works once, until ${when(expiresAt)} (${PAIRING_CODE_TTL_MS / 60_000} minutes). This page is the only place it's shown.</p>
<div class="qr" role="img" aria-label="The pairing link as a QR code">${raw(qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true }))}</div>
<p><code>${link}</code></p>
<p><a href="/admin">Back to the devices</a></p>`,
      });
    }),
  );

  const activeDevice = (id: string): Device | undefined => devices.list().find((d) => d.id === id && d.revokedAt === null);

  router.get("/devices/:id/revoke", (req: Request, res: Response) => {
    const d = activeDevice(req.params.id);
    if (!d) {
      sendSignedIn(res, 404, { title: "No such device", section: "devices", body: html`<p><a href="/admin">Back to the devices</a></p>` });
      return;
    }
    sendSignedIn(res, 200, {
      title: "Revoke a device",
      section: "devices",
      body: html`<p>Revoke <strong>${d.name}</strong>? It's signed out on its next request and must be paired again to come back.</p>
<form method="post" action="/admin/devices/${encodeURIComponent(d.id)}/revoke" class="actions">${csrfField(signedIn(res).session.csrf)}
<button class="danger">Revoke</button> <a href="/admin">Cancel</a></form>`,
    });
  });

  router.post(
    "/devices/:id/revoke",
    asyncHandler(async (req: Request, res: Response) => {
      const revoked = await devices.revoke(req.params.id);
      if (revoked === null) {
        sendSignedIn(res, 404, { title: "No such device", section: "devices", body: html`<p>It may have been revoked already. <a href="/admin">Back to the devices</a></p>` });
        return;
      }
      ctx.log(`admin: revoked device ${revoked.id} "${revoked.name}"`);
      res.redirect(303, "/admin?done=revoked");
    }),
  );
}
