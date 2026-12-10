import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { ConfigError, resolveConfig, type Env } from "../config";
import type { Runtime } from "../runtime";
import { openAdminStore, type AdminRecord, type AdminStore } from "./admin-store";
import { html, raw, type SafeHtml } from "./html";
import { page, csrfField, STYLE, type PageOptions } from "./layout";
import { createLoginLimiter, type LoginLimiter } from "./limiter";
import { HashBusy, hashPassword, passwordProblem, PASSWORD_MIN, verifyPassword } from "./password";
import { createSessions, sameSecret, type Session, type Sessions } from "./sessions";

/**
 * The admin web UI under /admin, on the API's own port, routed by the outer
 * app (runtime.ts) before the API: an admin cookie never authenticates an
 * API route, and a Bearer token never authenticates /admin. Off unless
 * ADMIN_UI is on; then /admin answers 404.
 *
 * Security, in short (the plan has the reasoning):
 * - First start: setting the password needs the setup code printed to the
 *   container log, so only someone who can read the host's logs can claim
 *   the server. Setup is exclusive (admin-store.ts create).
 * - Password: scrypt (password.ts). Sessions: in memory (sessions.ts), a
 *   `__Host-` cookie, HttpOnly, Secure, SameSite=Strict.
 * - Every POST: the Origin (else Referer) must be PUBLIC_URL's origin, or
 *   the request's own host while PUBLIC_URL is unset; signed-in forms also
 *   carry the session's CSRF token.
 * - Wrong passwords and setup codes are rate limited (limiter.ts).
 * - Every page: CSP without scripts, no framing, no caching, and a
 *   same-origin referrer policy (no-referrer made Chrome send Origin: null
 *   on form POSTs, which the Origin check refuses).
 */

export const COOKIE = "__Host-mdvju_admin";

export interface AdminContext {
  runtime: Runtime;
  env: Env;
  store: AdminStore;
  sessions: Sessions;
  limiter: LoginLimiter;
  now: () => number;
  log: (line: string) => void;
  warn: (line: string) => void;
}

/** What a signed-in request carries (res.locals.admin). */
export interface SignedIn {
  session: Session;
  record: AdminRecord;
  token: string;
}

export const signedIn = (res: Response): SignedIn => res.locals.admin as SignedIn;

/** Renders a page with status `status`. */
export function send(res: Response, status: number, options: PageOptions): void {
  res.status(status).type("html").send(page(options));
}

/** The page frame for a signed-in page. */
export function sendSignedIn(res: Response, status: number, options: Omit<PageOptions, "csrf">): void {
  send(res, status, { ...options, csrf: signedIn(res).session.csrf });
}

/**
 * Shows a secret once: stored in the session, then a redirect to
 * /admin/shown, which shows it and forgets it. A reload of that page shows
 * nothing new and makes nothing new.
 */
export function reveal(res: Response, shown: { title: string; section: "devices" | "settings"; body: SafeHtml }): void {
  signedIn(res).session.reveal = { title: shown.title, section: shown.section, body: shown.body.value };
  res.redirect(303, "/admin/shown");
}

/** An asynchronous handler, its rejection passed on to the error page. */
export function asyncHandler(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

/** A form field as a string ("" when missing or not a string). */
export function field(req: Request, name: string): string {
  const value = (req.body as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" ? value : "";
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function setSessionCookie(res: Response, token: string): void {
  res.append("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict`);
}

function clearSessionCookie(res: Response): void {
  res.append("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
}

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.origin === "null" ? null : u.origin;
  } catch {
    return null;
  }
}

/**
 * Whether a POST comes from this server's own pages: its Origin (or,
 * failing that, its Referer's origin) is PUBLIC_URL's origin, or, while
 * PUBLIC_URL is unset, has the request's own Host.
 */
export function sameOrigin(req: Request, publicUrl: string | undefined): boolean {
  const given = originOf(req.get("origin")) ?? originOf(req.get("referer"));
  if (given === null) return false;
  if (publicUrl) return given === originOf(publicUrl);
  const host = req.get("host");
  return host !== undefined && new URL(given).host === host;
}

/** The origin this request's form was sent from (Origin, else Referer), or null. */
export function requestOrigin(req: Request): string | null {
  return originOf(req.get("origin")) ?? originOf(req.get("referer"));
}

/**
 * Why saving `publicUrl` from this request would lock the admin out, or
 * null: forms are accepted only from PUBLIC_URL's origin, so a value whose
 * origin isn't the one this page is open at (http behind a TLS proxy, a
 * typo) refuses every form after it. `confirmed` is the admin's explicit
 * "I'll use the page at that address from now on".
 */
export function publicUrlLockout(req: Request, publicUrl: string, confirmed: boolean): string | null {
  if (publicUrl === "" || confirmed) return null;
  const target = originOf(publicUrl);
  const here = requestOrigin(req);
  if (target === null || here === null || target === here) return null;
  return `This page is open at ${here}, but the address would be ${target}. The admin page accepts forms only from that address, so every form after this one would be refused. Open the admin page at ${target} and save it there, or tick "I'll open the admin page at that address".`;
}

/** The checkbox that confirms a PUBLIC_URL other than the page's own address. */
export const publicUrlConfirmField = html`<label class="check"><input type="checkbox" name="publicUrlConfirmed" value="1"> I'll open the admin page at that address from now on</label>`;

/**
 * The address to suggest for PUBLIC_URL: this request's host, over https
 * unless it's this machine (behind a TLS proxy without TRUST_PROXY the
 * request looks like http, and the app needs https anyway).
 */
export function suggestedPublicUrl(req: Request): string {
  const host = req.get("host") ?? "localhost";
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
  return `${req.secure || !local ? "https" : "http"}://${host}`;
}

/**
 * The icon, read once at start from assets/: the repository's own in
 * src/, dist/assets/ in the image (the Dockerfile copies them there), both
 * two folders up from this file.
 */
const ASSETS = path.join(__dirname, "..", "..", "assets");
// Read on first request, not at load: a missing assets/ folder (a custom
// image) must cost only the icon (404), never the whole server.
const ICONS: Record<string, string> = {
  "/icon.png": "mdvju-server-icon-180.png",
  "/favicon.png": "mdvju-server-icon-32.png",
};
const iconCache = new Map<string, Buffer | null>();
function icon(file: string): Buffer | null {
  if (!iconCache.has(file)) {
    try { iconCache.set(file, fs.readFileSync(path.join(ASSETS, file))); }
    catch { console.warn(`admin: icon ${file} not found in ${ASSETS}`); iconCache.set(file, null); }
  }
  return iconCache.get(file) ?? null;
}

const CSP = "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function retryPage(res: Response, wait: number, title: string): void {
  res.setHeader("Retry-After", String(wait));
  send(res, 429, { title, body: html`<p>Too many wrong attempts. Try again in ${Math.ceil(wait / 60)} minute(s).</p>`, error: "Too many wrong attempts." });
}

/** Whether `req` came over HTTPS or from this machine: the Secure cookie sticks only then. */
function cookieWillStick(req: Request): boolean {
  return req.secure || ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
}

export interface AdminRoutes {
  /** Adds the signed-in pages (devices, sources, settings) to the router. */
  (router: Router, ctx: AdminContext): void;
}

export function createAdminContext(runtime: Runtime, env: Env, options: { now?: () => number; log?: (l: string) => void; warn?: (l: string) => void } = {}): AdminContext {
  const now = options.now ?? Date.now;
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;
  return {
    runtime,
    env,
    store: openAdminStore(runtime.config().secretsDir, now),
    sessions: createSessions(now),
    limiter: createLoginLimiter(now, warn),
    now,
    log,
    warn,
  };
}

export function createAdminRouter(ctx: AdminContext, pages: AdminRoutes[] = []): Router {
  const router = express.Router();
  const { store, sessions, limiter, runtime } = ctx;
  const forms = express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 50 });
  const parseForm = (req: Request, res: Response) =>
    new Promise<void>((resolve, reject) => forms(req, res, (err?: unknown) => (err ? reject(err) : resolve())));

  /**
   * Checks a password whose attempt the limiter already counted: forgiven
   * when right, and when the server was too busy to check it (HashBusy,
   * rethrown for the 503 page): congestion is no strike against the user.
   */
  const verifyOrForgive = async (ip: string, password: string, hash: string): Promise<boolean> => {
    try {
      const ok = await verifyPassword(password, hash);
      if (ok) limiter.forgive(ip);
      return ok;
    } catch (err) {
      if (err instanceof HashBusy) limiter.forgive(ip);
      throw err;
    }
  };

  // A password change, also one made with scripts/admin-password.sh, resets
  // the limiter: the owner who just reset the password can sign in at once.
  let knownEpoch: number | null = null;
  const noticePasswordChange = (epoch: number | null) => {
    if (knownEpoch !== null && epoch !== knownEpoch) limiter.reset();
    knownEpoch = epoch;
  };

  // The setup code: made when there's no password yet, kept in memory
  // only, printed to the log. A new one on every start until setup is done.
  let setupCode: string | null = null;
  const currentSetupCode = (): string => {
    if (setupCode === null) {
      setupCode = randomBytes(16).toString("base64url");
      const where = runtime.config().publicUrl ? `${runtime.config().publicUrl!.replace(/\/+$/, "")}/admin/setup` : "/admin/setup on this server";
      ctx.log(`admin: no admin password yet. Open ${where} and enter this setup code: ${setupCode}`);
    }
    return setupCode;
  };
  if (store.state().kind === "none") currentSetupCode();

  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // same-origin, not no-referrer: under no-referrer a browser sends
    // "Origin: null" on a form POST, which the origin check refuses. Other
    // sites still get no Referer, and cross-site POSTs still say "null".
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/style.css", (_req: Request, res: Response) => {
    res.type("css").send(STYLE);
  });

  // The icon, like the stylesheet, before any sign-in: the setup and
  // sign-in pages show it too. Two fixed files, nothing else is served.
  for (const [route, file] of Object.entries(ICONS)) {
    router.get(route, (_req: Request, res: Response) => {
      const png = icon(file);
      if (!png) { res.status(404).end(); return; }
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.type("png").send(png);
    });
  }

  // Where the password file stands decides which pages exist.
  router.use((req: Request, res: Response, next: NextFunction) => {
    const state = store.state();
    noticePasswordChange(state.kind === "set" ? state.record.sessionEpoch : null);
    if (state.kind === "broken") {
      send(res, 500, {
        title: "Admin unavailable",
        body: html`<p>The admin password file can't be read. Set a new password on the server's host with <code>scripts/admin-password.sh</code>.</p>`,
      });
      return;
    }
    if (state.kind === "none") {
      sessions.clear();
      currentSetupCode();
      if (req.path !== "/setup") {
        res.redirect(303, "/admin/setup");
        return;
      }
    } else if (req.path === "/setup") {
      res.redirect(303, "/admin/login");
      return;
    }
    next();
  });

  const publicUrlEditable = () => runtime.config().origins.PUBLIC_URL !== "env";

  const setupPage = (req: Request, res: Response, status: number, error: string | null = null) => {
    const suggested = field(req, "publicUrl") || runtime.config().publicUrl || suggestedPublicUrl(req);
    send(res, status, {
      title: "Set up the admin password",
      error,
      body: html`<p>The setup code is in the server's log: <code>docker compose logs server</code>. It changes on every start until a password is set.</p>
${cookieWillStick(req) ? "" : html`<p class="error">This page isn't on HTTPS: the browser won't keep the sign-in. Open it through your HTTPS address.</p>`}
<form method="post" action="/admin/setup" class="stack">
<label>Setup code <input type="text" name="code" autocomplete="off" required></label>
<label>New password <small>at least ${PASSWORD_MIN} characters</small><input type="password" name="password" autocomplete="new-password" required minlength="${PASSWORD_MIN}"></label>
<label>New password again <input type="password" name="confirm" autocomplete="new-password" required></label>
${
  publicUrlEditable()
    ? html`<label>Server address (PUBLIC_URL) <small>The HTTPS address your phone reaches this server at. It goes into pairing links, and the admin page accepts forms only from it.</small><input type="url" name="publicUrl" value="${suggested}"></label>
${error && error.startsWith("This page is open at") ? publicUrlConfirmField : ""}`
    : html`<p>Server address: <code>${runtime.config().publicUrl}</code> <small>(set in .env)</small></p>`
}
<button>Set password</button></form>`,
    });
  };

  router.get("/setup", (req: Request, res: Response) => setupPage(req, res, 200));

  router.post(
    "/setup",
    asyncHandler(async (req: Request, res: Response) => {
      const ip = req.ip ?? "";
      if (!sameOrigin(req, runtime.config().publicUrl)) return forbidden(res);
      await parseForm(req, res);
      // Checked and counted in one step, after the body is in (limiter.ts).
      const wait = limiter.attempt(ip);
      if (wait > 0) return retryPage(res, wait, "Set up the admin password");
      if (!sameSecret(field(req, "code"), currentSetupCode())) {
        ctx.warn(`admin: wrong setup code from ${ip}`);
        return setupPage(req, res, 401, "That setup code is wrong. Copy it from the server's log.");
      }
      limiter.forgive(ip);
      const password = field(req, "password");
      const problem = passwordProblem(password);
      if (problem) return setupPage(req, res, 400, problem);
      if (password !== field(req, "confirm")) return setupPage(req, res, 400, "The two passwords differ.");
      const publicUrl = field(req, "publicUrl").trim();
      if (publicUrlEditable()) {
        const lockout = publicUrlLockout(req, publicUrl, field(req, "publicUrlConfirmed") === "1");
        if (lockout) return setupPage(req, res, 400, lockout);
        try {
          const file = runtime.settings.read();
          resolveConfig(ctx.env, { ...file, settings: { ...file.settings, publicUrl } });
        } catch (err) {
          if (err instanceof ConfigError) return setupPage(req, res, 400, err.message);
          throw err;
        }
      }
      if (!(await store.create(await hashPassword(password)))) {
        send(res, 409, { title: "Already set up", body: html`<p>A password was set meanwhile. <a href="/admin/login">Sign in</a>.</p>` });
        return;
      }
      setupCode = null;
      ctx.log(`admin: password set up from ${ip}`);
      if (publicUrlEditable() && publicUrl !== (runtime.config().publicUrl ?? "")) {
        await runtime.save((f) => ({ ...f, settings: { ...f.settings, publicUrl } }));
        ctx.log(`admin: PUBLIC_URL set to ${publicUrl || "(none)"}`);
      }
      const state = store.state();
      if (state.kind !== "set") throw new Error("admin password file missing right after setup");
      setSessionCookie(res, sessions.create(state.record.sessionEpoch).token);
      res.redirect(303, "/admin");
    }),
  );

  const loginPage = (req: Request, res: Response, status: number, error: string | null = null) => {
    send(res, status, {
      title: "Sign in",
      error,
      body: html`${cookieWillStick(req) ? "" : html`<p class="error">This page isn't on HTTPS: the browser won't keep the sign-in. Open it through your HTTPS address.</p>`}
<form method="post" action="/admin/login" class="stack">
<label>Password <input type="password" name="password" autocomplete="current-password" required autofocus></label>
<button>Sign in</button></form>
<p class="muted">Forgot it? Run <code>scripts/admin-password.sh</code> on the server's host.</p>`,
    });
  };

  router.get("/login", (req: Request, res: Response) => {
    const st = store.state();
    if (st.kind === "set" && sessions.get(readCookie(req, COOKIE), st.record.sessionEpoch)) {
      res.redirect(303, "/admin");
      return;
    }
    loginPage(req, res, 200);
  });

  router.post(
    "/login",
    asyncHandler(async (req: Request, res: Response) => {
      const ip = req.ip ?? "";
      if (!sameOrigin(req, runtime.config().publicUrl)) return forbidden(res);
      await parseForm(req, res);
      const state = store.state();
      if (state.kind !== "set") {
        res.redirect(303, "/admin/setup");
        return;
      }
      // Checked and counted in one step, after the body is in; forgiven if
      // right (limiter.ts).
      const wait = limiter.attempt(ip);
      if (wait > 0) return retryPage(res, wait, "Sign in");
      if (!(await verifyOrForgive(ip, field(req, "password"), state.record.hash))) {
        ctx.warn(`admin: failed sign-in from ${ip}`);
        return loginPage(req, res, 401, "Wrong password.");
      }
      limiter.forgive(ip);
      ctx.log(`admin: signed in from ${ip}`);
      setSessionCookie(res, sessions.create(state.record.sessionEpoch).token);
      res.redirect(303, "/admin");
    }),
  );

  // Everything below needs a session.
  router.use((req: Request, res: Response, next: NextFunction) => {
    const state = store.state();
    const token = readCookie(req, COOKIE);
    const session = state.kind === "set" ? sessions.get(token, state.record.sessionEpoch) : null;
    if (session === null || state.kind !== "set") {
      res.redirect(303, "/admin/login");
      return;
    }
    res.locals.admin = { session, record: state.record, token: token! } satisfies SignedIn;
    next();
  });

  // Every signed-in POST: from our own origin, then parsed, then the CSRF token.
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") return next();
    if (!sameOrigin(req, runtime.config().publicUrl)) return forbidden(res);
    forms(req, res, (err?: unknown) => {
      if (err) return next(err);
      if (!sameSecret(field(req, "_csrf"), signedIn(res).session.csrf)) return forbidden(res);
      next();
    });
  });

  router.post("/logout", (_req: Request, res: Response) => {
    sessions.destroy(signedIn(res).token);
    clearSessionCookie(res);
    res.redirect(303, "/admin/login");
  });

  const passwordPage = (res: Response, status: number, error: string | null = null, notice: string | null = null) => {
    sendSignedIn(res, status, {
      title: "Change the admin password",
      section: "password",
      error,
      notice,
      body: html`<form method="post" action="/admin/password" class="stack">${csrfField(signedIn(res).session.csrf)}
<label>Current password <input type="password" name="current" autocomplete="current-password" required></label>
<label>New password <small>at least ${PASSWORD_MIN} characters</small><input type="password" name="password" autocomplete="new-password" required minlength="${PASSWORD_MIN}"></label>
<label>New password again <input type="password" name="confirm" autocomplete="new-password" required></label>
<button>Change password</button></form>
<p class="muted">Changing it signs out every other browser.</p>`,
    });
  };

  router.get("/shown", (_req: Request, res: Response) => {
    const session = signedIn(res).session;
    const shown = session.reveal;
    if (!shown) {
      res.redirect(303, "/admin");
      return;
    }
    delete session.reveal;
    sendSignedIn(res, 200, { title: shown.title, section: shown.section, body: raw(shown.body) });
  });

  router.get("/password", (req: Request, res: Response) => passwordPage(res, 200, null, req.query.done === "1" ? "Password changed. Every other browser is signed out." : null));

  router.post(
    "/password",
    asyncHandler(async (req: Request, res: Response) => {
      const ip = req.ip ?? "";
      const wait = limiter.attempt(ip);
      if (wait > 0) return retryPage(res, wait, "Change the admin password");
      if (!(await verifyOrForgive(ip, field(req, "current"), signedIn(res).record.hash))) {
        ctx.warn(`admin: wrong current password from ${ip}`);
        return passwordPage(res, 401, "The current password is wrong.");
      }
      limiter.forgive(ip);
      const password = field(req, "password");
      const problem = passwordProblem(password);
      if (problem) return passwordPage(res, 400, problem);
      if (password !== field(req, "confirm")) return passwordPage(res, 400, "The two new passwords differ.");
      await store.set(await hashPassword(password));
      sessions.clear();
      const state = store.state();
      if (state.kind !== "set") throw new Error("admin password file missing right after a change");
      setSessionCookie(res, sessions.create(state.record.sessionEpoch).token);
      ctx.log(`admin: password changed from ${ip}; every other session signed out`);
      res.redirect(303, "/admin/password?done=1");
    }),
  );

  for (const add of pages) add(router, ctx);

  router.use((_req: Request, res: Response) => {
    sendSignedIn(res, 404, { title: "Not found", body: html`<p><a href="/admin">Back to the devices</a></p>` });
  });

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof HashBusy) {
      res.setHeader("Retry-After", "5");
      send(res, 503, { title: "Busy", body: html`<p>Too many sign-ins at once. Try again in a moment.</p>` });
      return;
    }
    // A client's error (a body too large or malformed, too many fields, a
    // bad charset, an aborted request) keeps its 4xx and logs nothing: an
    // unauthenticated client mustn't be able to flood the log with stacks.
    const given = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
    const status = typeof given === "number" && given >= 400 && given < 500 ? given : 500;
    if (status === 500) ctx.warn(`admin: ${(err as Error).stack ?? String(err)}`);
    send(res, status, {
      title: status === 413 ? "Too large" : status === 500 ? "Something went wrong" : "Bad request",
      body: html`<p>${status === 500 ? "The server's log has the details. " : ""}<a href="/admin">Back</a></p>`,
    });
  });

  return router;
}

function forbidden(res: Response): void {
  send(res, 403, {
    title: "Refused",
    body: html`<p>This form didn't come from this server's own page (or the page was open too long). Go back, reload and try again.</p>`,
  });
}
