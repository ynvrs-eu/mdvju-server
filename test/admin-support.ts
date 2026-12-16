// Test helpers for the admin UI: a runtime with ADMIN_UI on, a clock the
// test moves, the log it wrote, and a cookie-carrying client (supertest's
// agent won't send a Secure cookie back over http).

import request from "supertest";
import * as fs from "fs";
import * as path from "path";
import { createRuntime, type Runtime } from "../src/runtime";
import type { TestVault } from "./support";

export const ORIGIN = "https://admin.example";
export const PASSWORD = "correct horse battery";

export interface AdminHarness {
  rt: Runtime;
  app: Runtime["app"];
  logs: string[];
  clock: { now: number };
  sourcesDir: string;
  /** The setup code the log printed last. */
  setupCode(): string;
}

export function makeAdmin(v: TestVault, env: Record<string, string> = {}): AdminHarness {
  const logs: string[] = [];
  const clock = { now: Date.parse("2026-12-09T10:00:00Z") };
  const sourcesDir = path.join(path.dirname(v.root), "sources");
  fs.mkdirSync(sourcesDir, { recursive: true });
  const rt = createRuntime(
    { VAULT_ROOT: v.root, SECRETS_DIR: v.secrets, SOURCES_DIR: sourcesDir, ADMIN_UI: "on", PUBLIC_URL: ORIGIN, ...env },
    { log: (l) => logs.push(l), warn: (l) => logs.push(l), now: () => clock.now, indexTtlMs: 0 },
  );
  return {
    rt,
    app: rt.app,
    logs,
    clock,
    sourcesDir,
    setupCode() {
      const line = [...logs].reverse().find((l) => l.includes("setup code: "));
      return /setup code: (\S+)/.exec(line ?? "")![1];
    },
  };
}

/** The session cookie a response set, as a Cookie header value; "" if none. */
export function cookieFrom(res: request.Response): string {
  const set = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  const c = set.find((s) => s.startsWith("__Host-mdvju_admin=") && !s.includes("Max-Age=0"));
  return c ? c.split(";")[0] : "";
}

/** The CSRF token in a page's forms. */
export function csrfOf(page: string): string {
  return /name="_csrf" value="([^"]+)"/.exec(page)![1];
}

/** Posts a form with this server's Origin. */
export function post(h: AdminHarness, url: string, form: Record<string, string>, cookie = "", origin = ORIGIN) {
  const req = request(h.app).post(url).type("form").send(form);
  if (origin) req.set("Origin", origin);
  if (cookie) req.set("Cookie", cookie);
  return req;
}

export function get(h: AdminHarness, url: string, cookie = "") {
  const req = request(h.app).get(url);
  if (cookie) req.set("Cookie", cookie);
  return req;
}

/** Sets the first password with the logged setup code; returns the session cookie. */
export async function setUp(h: AdminHarness, password = PASSWORD): Promise<string> {
  const res = await post(h, "/admin/setup", { code: h.setupCode(), password, confirm: password, publicUrl: ORIGIN });
  if (res.status !== 303) throw new Error(`setup failed: ${res.status} ${res.text}`);
  return cookieFrom(res);
}

/** A signed-in cookie and that page's CSRF token. */
export async function signIn(h: AdminHarness, password = PASSWORD): Promise<{ cookie: string; csrf: string }> {
  const res = await post(h, "/admin/login", { password });
  if (res.status !== 303) throw new Error(`login failed: ${res.status}`);
  const cookie = cookieFrom(res);
  return { cookie, csrf: csrfOf((await get(h, "/admin", cookie)).text) };
}
