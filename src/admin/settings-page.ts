import type { Request, Response, Router } from "express";
import { randomBytes } from "crypto";
import { version } from "../../package.json";
import { ConfigError, EDITABLE, type EditableKey, type ResolvedConfig } from "../config";
import { SettingsFileError, type StoredSettings } from "../settings";
import { html, type SafeHtml } from "./html";
import { csrfField } from "./layout";
import { asyncHandler, field, publicUrlConfirmField, publicUrlLockout, sendSignedIn, signedIn, type AdminContext } from "./router";
import { when } from "./devices-page";

/**
 * The Settings page (/admin/settings): the settings that are env vars,
 * editable here unless the environment sets them. An env-set value wins
 * and is shown locked; a crafted POST for it is ignored (or refused, for
 * the token). Every save goes through runtime.save: validated with the
 * startup messages first, then written and applied, no restart.
 *
 * Never shown: the AUTH_TOKEN (only once, when generated here) and the
 * demo pairing code (only once, when set here).
 */

const NOTICES: Record<string, string> = {
  saved: "Saved and applied.",
  "token-removed": "The shared token is removed. Requests with it are refused from now on.",
  "demo-off": "Demo pairing is off.",
};

const LABELS: Record<EditableKey, string> = {
  PUBLIC_URL: "Server address (PUBLIC_URL)",
  TRUST_PROXY: "Trusted proxy (TRUST_PROXY)",
  CORS_ORIGIN: "Browser origin allowed to call the API (CORS_ORIGIN)",
  AUTH_TOKEN: "Shared token (AUTH_TOKEN)",
  DEMO_PAIRING_CODE: "Demo pairing code (DEMO_PAIRING_CODE)",
  DEMO_PAIRING_EXPIRES: "Demo code expires (DEMO_PAIRING_EXPIRES)",
  DEMO_MAX_DEVICES: "Most demo devices (DEMO_MAX_DEVICES)",
};

const HELP: Partial<Record<EditableKey, string>> = {
  PUBLIC_URL: "The HTTPS address your phone reaches this server at, e.g. https://notes.example.com. It goes into pairing links.",
  TRUST_PROXY: "Behind a reverse proxy: its IP or CIDR, loopback, uniquelocal, or a hop count such as 1. Empty: none.",
  CORS_ORIGIN: "Only for a browser client, e.g. http://localhost:8081. Empty: none; the iOS app needs none.",
  DEMO_PAIRING_EXPIRES: "An ISO date: 2026-12-15 or 2026-12-15T12:00:00Z.",
  DEMO_MAX_DEVICES: "Default 20. A new pairing past it revokes the oldest demo device.",
};

const locked = (config: ResolvedConfig, key: EditableKey) => config.origins[key] === "env";

function originNote(config: ResolvedConfig, key: EditableKey): SafeHtml {
  switch (config.origins[key]) {
    case "env":
      return html`<small>Set in .env; remove it there to edit here.</small>`;
    case "file":
      return html`<small>Saved here.</small>`;
    default:
      return html`<small>Not set.</small>`;
  }
}

/** A text field for a setting, or its value read-only when env sets it. */
function textField(config: ResolvedConfig, key: EditableKey, name: string, posted?: string): SafeHtml {
  const help = HELP[key];
  if (locked(config, key)) {
    return html`<div><strong>${LABELS[key]}</strong><br><code>${config.values[key]}</code><br>${originNote(config, key)}</div>`;
  }
  return html`<label>${LABELS[key]} ${originNote(config, key)}${help ? html`<small>${help}</small>` : ""}<input type="text" name="${name}" value="${posted ?? config.values[key]}" autocomplete="off"></label>`;
}

export function settingsPages(router: Router, ctx: AdminContext): void {
  const { runtime } = ctx;

  /** Saves the given settings (undefined = leave as is, "" = remove); throws ConfigError. */
  async function saveSettings(changes: Partial<Record<EditableKey, string>>): Promise<void> {
    const changed: EditableKey[] = [];
    await runtime.save((file) => {
      const settings: StoredSettings = { ...file.settings };
      for (const [key, value] of Object.entries(changes) as [EditableKey, string | undefined][]) {
        if (value === undefined || locked(runtime.config(), key)) continue;
        const fileKey = EDITABLE[key];
        if ((settings[fileKey] ?? "") !== value.trim()) changed.push(key);
        if (value.trim() === "") delete settings[fileKey];
        else settings[fileKey] = value.trim();
      }
      return { ...file, settings };
    });
    // Names only, never a value: some are secrets.
    if (changed.length > 0) ctx.log(`admin: settings changed: ${changed.join(", ")}`);
  }

  const page = (req: Request, res: Response, status: number, error: string | null = null) => {
    const config = runtime.config();
    const csrf = signedIn(res).session.csrf;
    // A refused save shows what was typed, not the value in force.
    const posted = (name: string): string | undefined => (req.method === "POST" && req.body && name in req.body ? field(req, name) : undefined);
    const tokenSet = config.authToken !== "";
    const demo = config.demoPairing;
    sendSignedIn(res, status, {
      title: "Settings",
      section: "settings",
      error,
      notice: NOTICES[String(req.query.done)] ?? null,
      body: html`<p>Values set in <code>.env</code> win over the ones saved here and are shown locked. A change here applies at once, no restart.</p>
<h2>Address and network</h2>
<form method="post" action="/admin/settings/general" class="stack">${csrfField(csrf)}
${textField(config, "PUBLIC_URL", "publicUrl", posted("publicUrl"))}
${error?.startsWith("This page is open at") ? publicUrlConfirmField : ""}
${textField(config, "TRUST_PROXY", "trustProxy", posted("trustProxy"))}
${textField(config, "CORS_ORIGIN", "corsOrigin", posted("corsOrigin"))}
${["PUBLIC_URL", "TRUST_PROXY", "CORS_ORIGIN"].every((k) => locked(config, k as EditableKey)) ? "" : html`<div><button>Save</button></div>`}</form>

<h2>${LABELS.AUTH_TOKEN}</h2>
<p>For typing the address and a token into the app by hand instead of pairing. While it's set, it works next to the paired devices.</p>
<p>${tokenSet ? "Set." : "Not set."} ${originNote(config, "AUTH_TOKEN")}</p>
${
  locked(config, "AUTH_TOKEN")
    ? ""
    : html`<div class="actions">${
        tokenSet
          ? html`<a href="/admin/settings/token/generate">Generate a new one…</a> <a href="/admin/settings/token/remove">Remove…</a>`
          : html`<form method="post" action="/admin/settings/token/generate" class="inline">${csrfField(csrf)}<button class="secondary">Generate a token</button></form>`
      }</div>`
}

<h2>Public demo server only</h2>
<p class="muted">Never on your own server: a pairing code any device may use, again and again, until it expires.</p>
<p>${demo ? html`On: code set, expires ${when(new Date(demo.expiresAt).toISOString())}${Date.now() >= demo.expiresAt ? " (expired)" : ""}, at most ${demo.maxDevices} demo devices.` : "Off."}</p>
<form method="post" action="/admin/settings/demo" class="stack">${csrfField(csrf)}
${
  locked(config, "DEMO_PAIRING_CODE")
    ? html`<div><strong>${LABELS.DEMO_PAIRING_CODE}</strong><br>${originNote(config, "DEMO_PAIRING_CODE")}</div>`
    : html`<label>${LABELS.DEMO_PAIRING_CODE} ${originNote(config, "DEMO_PAIRING_CODE")}<small>At least 16 random bytes, base64url. Empty: keep the current one.</small><input type="password" name="demoPairingCode" autocomplete="off"></label>`
}
${textField(config, "DEMO_PAIRING_EXPIRES", "demoPairingExpires", posted("demoPairingExpires"))}
${textField(config, "DEMO_MAX_DEVICES", "demoMaxDevices", posted("demoMaxDevices"))}
<div class="actions"><button>Save demo settings</button></div></form>
${
  demo && !locked(config, "DEMO_PAIRING_CODE") && !locked(config, "DEMO_PAIRING_EXPIRES")
    ? html`<form method="post" action="/admin/settings/demo/off" class="actions">${csrfField(csrf)}<button class="secondary">Turn demo pairing off</button></form>`
    : ""
}

<h2>Fixed by the container</h2>
<div class="table"><table><tbody>
<tr><th>Server version</th><td>${version}</td></tr>
<tr><th>Vault (VAULT_ROOT)</th><td><code>${config.vaultRoot}</code></td></tr>
<tr><th>Sources folder (SOURCES_DIR)</th><td><code>${config.sourcesDir ?? "not set"}</code></td></tr>
<tr><th>Secrets folder (SECRETS_DIR)</th><td><code>${config.secretsDir}</code></td></tr>
<tr><th>Port (PORT)</th><td>${config.port}</td></tr>
</tbody></table></div>
<p class="muted">The vault's folder on the host (VAULT_HOST_PATH) and the address the port is published on (BIND_ADDRESS) are in <code>.env</code>; the server can't see them.</p>`,
    });
  };

  /** Runs a save; a refused value re-renders the page with its message (400), nothing applied. */
  async function attempt(req: Request, res: Response, run: () => Promise<void>): Promise<boolean> {
    try {
      await run();
      return true;
    } catch (err) {
      if (err instanceof ConfigError || err instanceof SettingsFileError) {
        page(req, res, 400, err.message);
        return false;
      }
      throw err;
    }
  }

  router.get("/settings", (req: Request, res: Response) => page(req, res, 200));

  router.post(
    "/settings/general",
    asyncHandler(async (req: Request, res: Response) => {
      const publicUrl = field(req, "publicUrl").trim();
      if (!locked(runtime.config(), "PUBLIC_URL") && publicUrl !== runtime.config().values.PUBLIC_URL) {
        const lockout = publicUrlLockout(req, publicUrl, field(req, "publicUrlConfirmed") === "1");
        if (lockout) return page(req, res, 400, lockout);
      }
      const ok = await attempt(req, res, () =>
        saveSettings({ PUBLIC_URL: field(req, "publicUrl"), TRUST_PROXY: field(req, "trustProxy"), CORS_ORIGIN: field(req, "corsOrigin") }),
      );
      if (ok) res.redirect(303, "/admin/settings?done=saved");
    }),
  );

  const tokenLocked = (res: Response): boolean => {
    if (!locked(runtime.config(), "AUTH_TOKEN")) return false;
    sendSignedIn(res, 409, { title: "Set in .env", section: "settings", body: html`<p>AUTH_TOKEN is set in .env; change or remove it there.</p>` });
    return true;
  };

  const confirmPage = (res: Response, title: string, text: string, action: string, button: string) =>
    sendSignedIn(res, 200, {
      title,
      section: "settings",
      body: html`<p>${text}</p><form method="post" action="${action}" class="actions">${csrfField(signedIn(res).session.csrf)}
<button class="danger">${button}</button> <a href="/admin/settings">Cancel</a></form>`,
    });

  router.get("/settings/token/generate", (_req: Request, res: Response) => {
    if (tokenLocked(res)) return;
    confirmPage(res, "New shared token", "The current token stops working at once: every app that uses it must be given the new one.", "/admin/settings/token/generate", "Generate a new token");
  });

  router.post(
    "/settings/token/generate",
    asyncHandler(async (req: Request, res: Response) => {
      if (tokenLocked(res)) return;
      const token = randomBytes(32).toString("base64url");
      if (!(await attempt(req, res, () => saveSettings({ AUTH_TOKEN: token })))) return;
      sendSignedIn(res, 200, {
        title: "New shared token",
        section: "settings",
        body: html`<p>Copy it now: this page is the only place it's shown.</p><p><code>${token}</code></p><p><a href="/admin/settings">Back to the settings</a></p>`,
      });
    }),
  );

  router.get("/settings/token/remove", (_req: Request, res: Response) => {
    if (tokenLocked(res)) return;
    confirmPage(res, "Remove the shared token", "Every app that uses the token instead of pairing is signed out at once. Paired devices are not affected.", "/admin/settings/token/remove", "Remove the token");
  });

  router.post(
    "/settings/token/remove",
    asyncHandler(async (req: Request, res: Response) => {
      if (tokenLocked(res)) return;
      if (await attempt(req, res, () => saveSettings({ AUTH_TOKEN: "" }))) res.redirect(303, "/admin/settings?done=token-removed");
    }),
  );

  router.post(
    "/settings/demo",
    asyncHandler(async (req: Request, res: Response) => {
      const code = field(req, "demoPairingCode").trim();
      const changes = {
        // Empty keeps the current code.
        DEMO_PAIRING_CODE: code === "" ? undefined : code,
        DEMO_PAIRING_EXPIRES: field(req, "demoPairingExpires"),
        DEMO_MAX_DEVICES: field(req, "demoMaxDevices"),
      };
      if (!(await attempt(req, res, () => saveSettings(changes)))) return;
      if (code !== "" && !locked(runtime.config(), "DEMO_PAIRING_CODE")) {
        sendSignedIn(res, 200, {
          title: "Demo pairing code set",
          section: "settings",
          body: html`<p>Saved and applied. Its link: <code>scripts/demo-pair-link.sh</code> on the host. This page is the only place the code is shown again: <code>${code}</code></p><p><a href="/admin/settings">Back to the settings</a></p>`,
        });
        return;
      }
      res.redirect(303, "/admin/settings?done=saved");
    }),
  );

  router.post(
    "/settings/demo/off",
    asyncHandler(async (req: Request, res: Response) => {
      if (await attempt(req, res, () => saveSettings({ DEMO_PAIRING_CODE: "", DEMO_PAIRING_EXPIRES: "", DEMO_MAX_DEVICES: "" }))) {
        res.redirect(303, "/admin/settings?done=demo-off");
      }
    }),
  );
}
