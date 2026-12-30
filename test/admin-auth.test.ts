// The admin UI's sign-in and its protections (src/admin/): the ADMIN_UI
// switch, first-start setup with the logged code, sessions, CSRF, rate
// limits, password changes and the CLI reset.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import type { AddressInfo } from "net";
import * as path from "path";
import { ConfigError } from "../src/config";
import { clientKey, createLoginLimiter } from "../src/admin/limiter";
import { createRuntime } from "../src/runtime";
import { escapeHtml, html } from "../src/admin/html";
import { hashPassword, verifyPassword } from "../src/admin/password";
import { makeVault, type TestVault } from "./support";
import { cookieFrom, csrfOf, get, makeAdmin, ORIGIN, PASSWORD, post, setUp, signIn, type AdminHarness } from "./admin-support";

let v: TestVault;
let h: AdminHarness;

beforeEach(() => {
  v = makeVault({ "Note.md": "# Note\n" });
});

afterEach(() => v.cleanup());

const adminFile = () => path.join(v.secrets, "admin.json");

describe("the ADMIN_UI switch", () => {
  it("off by default: /admin and everything under it is a 404, not the API's 401, and no setup code is logged", async () => {
    const logs: string[] = [];
    for (const ADMIN_UI of [undefined, "", "off"]) {
      const rt = createRuntime({ VAULT_ROOT: v.root, SECRETS_DIR: v.secrets, ...(ADMIN_UI === undefined ? {} : { ADMIN_UI }) }, { log: (l) => logs.push(l), warn: () => {} });
      for (const url of ["/admin", "/admin/", "/admin/login", "/admin/setup", "/admin/style.css"]) {
        expect((await request(rt.app).get(url)).status, `${ADMIN_UI} ${url}`).toBe(404);
      }
      expect((await request(rt.app).post("/admin/login").set("Origin", ORIGIN).type("form").send({ password: "x" })).status).toBe(404);
    }
    expect(logs.join("\n")).not.toMatch(/setup code/);
  });

  it("an unknown value stops the server", () => {
    expect(() => createRuntime({ VAULT_ROOT: v.root, SECRETS_DIR: v.secrets, ADMIN_UI: "maybe" }, { log: () => {}, warn: () => {} })).toThrow(ConfigError);
  });
});

describe("first-start setup", () => {
  beforeEach(() => {
    h = makeAdmin(v);
  });

  it("logs a setup code, and sends every page to /admin/setup until a password exists", async () => {
    expect(h.setupCode()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    for (const url of ["/admin", "/admin/login", "/admin/password", "/admin/nope"]) {
      const res = await get(h, url);
      expect(res.status, url).toBe(303);
      expect(res.headers.location).toBe("/admin/setup");
    }
    expect((await get(h, "/admin/setup")).status).toBe(200);
  });

  it("refuses a missing or wrong setup code, and writes nothing", async () => {
    for (const code of ["", "wrong", h.setupCode() + "x"]) {
      const res = await post(h, "/admin/setup", { code, password: PASSWORD, confirm: PASSWORD });
      expect(res.status, code).toBe(401);
    }
    expect(fs.existsSync(adminFile())).toBe(false);
    expect(h.logs.join("\n")).toMatch(/wrong setup code from /);
  });

  it("refuses a short password or a mismatch even with the right code", async () => {
    expect((await post(h, "/admin/setup", { code: h.setupCode(), password: "short", confirm: "short" })).status).toBe(400);
    expect((await post(h, "/admin/setup", { code: h.setupCode(), password: PASSWORD, confirm: PASSWORD + "!" })).status).toBe(400);
    expect(fs.existsSync(adminFile())).toBe(false);
  });

  it("with the right code: the password is stored hashed (0600), the browser is signed in, and setup is closed", async () => {
    const code = h.setupCode();
    const res = await post(h, "/admin/setup", { code, password: PASSWORD, confirm: PASSWORD, publicUrl: ORIGIN });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/admin");
    const stored = fs.readFileSync(adminFile(), "utf-8");
    expect(stored).not.toContain(PASSWORD);
    expect(JSON.parse(stored).hash).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(fs.statSync(adminFile()).mode & 0o777).toBe(0o600);
    expect((await get(h, "/admin", cookieFrom(res))).status).toBe(200);
    // Setup is gone: the page redirects, and the old code is no use.
    expect((await get(h, "/admin/setup")).headers.location).toBe("/admin/login");
    expect((await post(h, "/admin/setup", { code, password: "another password!", confirm: "another password!" })).headers.location).toBe("/admin/login");
  });

  it("two setups at once: exactly one wins", async () => {
    const code = h.setupCode();
    const results = await Promise.all(
      ["first password one", "second password two"].map((pw) => post(h, "/admin/setup", { code, password: pw, confirm: pw, publicUrl: ORIGIN })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([303, 409]);
    const winner = results.find((r) => r.status === 303)!;
    const winnerPw = winner === results[0] ? "first password one" : "second password two";
    expect(await verifyPassword(winnerPw, JSON.parse(fs.readFileSync(adminFile(), "utf-8")).hash)).toBe(true);
  });

  it("without PUBLIC_URL: the form suggests https on the request's host, the Host check stands in for it, and setup saves it", async () => {
    v.cleanup();
    v = makeVault({ "Note.md": "# Note\n" });
    h = makeAdmin(v, { PUBLIC_URL: "" });
    // Behind a TLS proxy without TRUST_PROXY the request looks like http: still https.
    const form = await get(h, "/admin/setup").set("Host", "notes.example");
    expect(form.text).toContain('name="publicUrl" value="https://notes.example"');
    // On this machine over http: http.
    expect((await get(h, "/admin/setup").set("Host", "localhost:3099")).text).toContain('name="publicUrl" value="http://localhost:3099"');
    // An address other than the page's own would refuse every later form: refused unless ticked.
    const elsewhere = await post(h, "/admin/setup", { code: h.setupCode(), password: PASSWORD, confirm: PASSWORD, publicUrl: "http://notes.example" }, "", "https://notes.example").set("Host", "notes.example");
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.text).toContain("This page is open at https://notes.example");
    expect(elsewhere.text).toContain('name="publicUrlConfirmed"');
    expect(fs.existsSync(adminFile())).toBe(false);
    const foreign = await post(h, "/admin/setup", { code: h.setupCode(), password: PASSWORD, confirm: PASSWORD, publicUrl: "https://notes.example" }, "", "https://evil.example").set("Host", "notes.example");
    expect(foreign.status).toBe(403);
    const bad = await post(h, "/admin/setup", { code: h.setupCode(), password: PASSWORD, confirm: PASSWORD, publicUrl: "notes.example" }, "", "https://notes.example").set("Host", "notes.example");
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("PUBLIC_URL must be");
    const ok = await post(h, "/admin/setup", { code: h.setupCode(), password: PASSWORD, confirm: PASSWORD, publicUrl: "https://notes.example" }, "", "https://notes.example").set("Host", "notes.example");
    expect(ok.status).toBe(303);
    expect(h.rt.config().publicUrl).toBe("https://notes.example");
    expect(h.rt.config().origins.PUBLIC_URL).toBe("file");
  });

  it("a fresh start without a password logs a new code", () => {
    const first = h.setupCode();
    const again = makeAdmin(v);
    expect(again.setupCode()).not.toBe(first);
  });
});

describe("signing in", () => {
  beforeEach(async () => {
    h = makeAdmin(v);
    await setUp(h);
  });

  it("the right password signs in with a strict cookie; a wrong one is a 401, logged with the IP and never the password", async () => {
    const wrong = await post(h, "/admin/login", { password: "not the password" });
    expect(wrong.status).toBe(401);
    expect(cookieFrom(wrong)).toBe("");
    expect(h.logs.join("\n")).toMatch(/failed sign-in from \S+/);
    expect(h.logs.join("\n")).not.toContain("not the password");

    const ok = await post(h, "/admin/login", { password: PASSWORD });
    expect(ok.status).toBe(303);
    const setCookie = ([] as string[]).concat(ok.headers["set-cookie"]).find((c) => c.startsWith("__Host-mdvju_admin="))!;
    expect(setCookie).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
    expect(setCookie.split(";")[0].split("=")[1]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await get(h, "/admin", cookieFrom(ok))).status).toBe(200);
  });

  it("every admin page sends the CSP and anti-framing headers, never cached", async () => {
    for (const url of ["/admin/login", "/admin"]) {
      const res = await get(h, url);
      expect(res.headers["content-security-policy"]).toBe(
        "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("same-origin");
    }
  });

  it("the icon needs no sign-in, before or after setup, and every page links it", async () => {
    const fresh = makeVault({});
    const before = makeAdmin(fresh);
    for (const harness of [before, h]) {
      for (const [url, size] of [["/admin/icon.png", 180], ["/admin/favicon.png", 32]] as const) {
        const res = await get(harness, url);
        expect(res.status, url).toBe(200);
        expect(res.headers["content-type"]).toBe("image/png");
        expect(res.headers["content-security-policy"]).toContain("img-src 'self'");
        // A PNG's width and height are at bytes 16 and 20 of the IHDR chunk.
        expect([res.body.readUInt32BE(16), res.body.readUInt32BE(20)]).toEqual([size, size]);
      }
    }
    fresh.cleanup();
    for (const url of ["/admin/icon.png/x", "/admin/icon.png.bak", "/admin/assets/mdvju-server-icon-180.png", "/admin/../assets/mdvju-server-icon-180.png"]) {
      expect((await get(h, url)).status, url).not.toBe(200);
    }
    const login = await get(h, "/admin/login");
    expect(login.text).toContain('<link rel="icon" type="image/png" sizes="32x32" href="/admin/favicon.png">');
    expect(login.text).toContain('<img src="/admin/icon.png"');
  });

  it("the 11th wrong password from one IP is a 429, even with the right password; 15 minutes later it may try again", async () => {
    for (let i = 0; i < 10; i++) expect((await post(h, "/admin/login", { password: `wrong ${i} xxxxxxx` })).status).toBe(401);
    const blocked = await post(h, "/admin/login", { password: PASSWORD });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    h.clock.now += 15 * 60_000 + 1;
    expect((await post(h, "/admin/login", { password: PASSWORD })).status).toBe(303);
  }, 30_000);

  it("concurrent wrong passwords from one IP can't get past the limit; right ones don't count against it", async () => {
    for (let i = 0; i < 12; i++) expect((await post(h, "/admin/login", { password: PASSWORD })).status).toBe(303);
    const burst = await Promise.all(Array.from({ length: 16 }, (_, i) => post(h, "/admin/login", { password: `wrong guess ${i}!` })));
    const statuses = burst.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(6);
  }, 30_000);

  it("the global cap: after 100 failures in an hour, an address with a failure of its own is refused, one without still gets in", async () => {
    v.cleanup();
    v = makeVault();
    h = makeAdmin(v, { TRUST_PROXY: "loopback" });
    const setup = (ip: string, code: string) =>
      post(h, "/admin/setup", { code, password: PASSWORD, confirm: PASSWORD, publicUrl: ORIGIN }).set("X-Forwarded-For", ip);
    // Setup codes share the limiter and need no scrypt, so they're quick.
    for (let ip = 0; ip < 10; ip++) {
      for (let i = 0; i < 10; i++) expect((await setup(`198.51.100.${ip}`, "wrong")).status).toBe(401);
    }
    expect(h.logs.join("\n")).toMatch(/100 failed logins in the last hour/);
    // A new address gets one try; once it failed, it waits for the hour.
    expect((await setup("203.0.113.7", "wrong")).status).toBe(401);
    const again = await setup("203.0.113.7", h.setupCode());
    expect(again.status).toBe(429);
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(55 * 60);
    // The owner, from an address with no failures, isn't locked out.
    expect((await setup("203.0.113.9", h.setupCode())).status).toBe(303);
  });

  it("a slow request body can't slip past the limit: the check and the count happen together, after the body", async () => {
    const server = h.app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      const N = 25;
      const body = "password=" + encodeURIComponent("not the password at all");
      // Every request's headers first, bodies held back.
      const sockets = await Promise.all(
        Array.from({ length: N }, () =>
          new Promise<net.Socket>((resolve) => {
            const s = net.connect(port, "127.0.0.1", () => {
              s.write(`POST /admin/login HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
              resolve(s);
            });
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 200));
      const statuses = await Promise.all(
        sockets.map(
          (s) =>
            new Promise<number>((resolve) => {
              let text = "";
              s.on("data", (d: Buffer) => (text += d.toString()));
              s.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0)));
              s.write(body);
            }),
        ),
      );
      expect(statuses.filter((s) => s === 401)).toHaveLength(10);
      expect(statuses.filter((s) => s === 429)).toHaveLength(N - 10);
    } finally {
      server.close();
    }
  }, 30_000);

  it("a request the server was too busy to check (503) is no strike against the client", async () => {
    v.cleanup();
    v = makeVault();
    h = makeAdmin(v, { TRUST_PROXY: "loopback" });
    await setUp(h);
    // 2 hashes run and 32 wait; past that it's a 503.
    const burst = await Promise.all(
      Array.from({ length: 80 }, (_, i) => post(h, "/admin/login", { password: "wrong password here" }).set("X-Forwarded-For", `198.51.100.${i}`)),
    );
    const busy = burst.map((r, i) => (r.status === 503 ? i : -1)).filter((i) => i >= 0);
    expect(busy.length).toBeGreaterThan(0);
    const ip = `198.51.100.${busy[0]}`;
    for (let i = 0; i < 10; i++) expect((await post(h, "/admin/login", { password: `wrong ${i} xxxxxxxx` }).set("X-Forwarded-For", ip)).status).toBe(401);
    expect((await post(h, "/admin/login", { password: PASSWORD }).set("X-Forwarded-For", ip)).status).toBe(429);
  }, 30_000);

  it("an admin cookie opens no API route, and a Bearer token doesn't open /admin", async () => {
    const { cookie } = await signIn(h);
    const { code } = await h.rt.devices.createPairingCode("Phone", "cli");
    const token = (await request(h.app).post("/pair").send({ code })).body.refreshToken;
    for (const url of ["/devices", "/status", "/tree"]) expect((await request(h.app).get(url).set("Cookie", cookie)).status, url).toBe(401);
    const bearer = await request(h.app).get("/admin").set("Authorization", `Bearer ${token}`);
    expect(bearer.status).toBe(303);
    expect(bearer.headers.location).toBe("/admin/login");
  });

  it("idle for 30 minutes signs out", async () => {
    const { cookie } = await signIn(h);
    h.clock.now += 29 * 60_000;
    expect((await get(h, "/admin", cookie)).status).toBe(200);
    h.clock.now += 31 * 60_000;
    expect((await get(h, "/admin", cookie)).headers.location).toBe("/admin/login");
  });

  it("a session ends after 12 hours however busy", async () => {
    const { cookie } = await signIn(h);
    for (let t = 0; t < 12 * 60; t += 20) {
      h.clock.now += 20 * 60_000;
      const res = await get(h, "/admin", cookie);
      expect(res.status, `${t + 20} min`).toBe(t + 20 <= 12 * 60 ? 200 : 303);
    }
    h.clock.now += 20 * 60_000;
    expect((await get(h, "/admin", cookie)).status).toBe(303);
  });

  it("at most 10 sessions: the 11th drops the oldest", async () => {
    const first = (await signIn(h)).cookie;
    for (let i = 0; i < 10; i++) await signIn(h);
    expect((await get(h, "/admin", first)).status).toBe(303);
  });

  it("signing out ends the session", async () => {
    const { cookie, csrf } = await signIn(h);
    const out = await post(h, "/admin/logout", { _csrf: csrf }, cookie);
    expect(out.status).toBe(303);
    expect(([] as string[]).concat(out.headers["set-cookie"]).join()).toContain("Max-Age=0");
    expect((await get(h, "/admin", cookie)).status).toBe(303);
  });
});

describe("CSRF", () => {
  let cookie: string;
  let csrf: string;
  beforeEach(async () => {
    h = makeAdmin(v);
    await setUp(h);
    ({ cookie, csrf } = await signIn(h));
  });

  it("a signed-in POST without Origin, with a foreign Origin, or without the CSRF token is a 403 and does nothing", async () => {
    const tries = [
      post(h, "/admin/logout", { _csrf: csrf }, cookie, ""),
      post(h, "/admin/logout", { _csrf: csrf }, cookie, "https://evil.example"),
      post(h, "/admin/logout", { _csrf: csrf }, cookie, "null"),
      post(h, "/admin/logout", {}, cookie),
      post(h, "/admin/logout", { _csrf: "x" + csrf }, cookie),
    ];
    for (const res of await Promise.all(tries)) expect(res.status).toBe(403);
    expect((await get(h, "/admin", cookie)).status).toBe(200);
  });

  it("the Referer stands in for a missing Origin", async () => {
    const res = await post(h, "/admin/logout", { _csrf: csrf }, cookie, "").set("Referer", `${ORIGIN}/admin`);
    expect(res.status).toBe(303);
  });

  it("login and setup check the Origin too", async () => {
    expect((await post(h, "/admin/login", { password: PASSWORD }, "", "https://evil.example")).status).toBe(403);
    expect((await post(h, "/admin/login", { password: PASSWORD }, "", "")).status).toBe(403);
  });

  it("another session's CSRF token doesn't do", async () => {
    const other = await signIn(h);
    expect((await post(h, "/admin/logout", { _csrf: other.csrf }, cookie)).status).toBe(403);
  });
});

describe("changing the password", () => {
  beforeEach(async () => {
    h = makeAdmin(v);
    await setUp(h);
  });

  it("needs the current password; a change signs out every other session and keeps this one", async () => {
    const mine = await signIn(h);
    const other = await signIn(h);
    const wrong = await post(h, "/admin/password", { _csrf: mine.csrf, current: "not it at all", password: "a new password!", confirm: "a new password!" }, mine.cookie);
    expect(wrong.status).toBe(401);
    const res = await post(h, "/admin/password", { _csrf: mine.csrf, current: PASSWORD, password: "a new password!", confirm: "a new password!" }, mine.cookie);
    expect(res.status).toBe(303);
    expect((await get(h, "/admin", other.cookie)).status).toBe(303);
    expect((await get(h, "/admin", mine.cookie)).status).toBe(303);
    expect((await get(h, "/admin", cookieFrom(res))).status).toBe(200);
    expect((await post(h, "/admin/login", { password: PASSWORD })).status).toBe(401);
    expect((await post(h, "/admin/login", { password: "a new password!" })).status).toBe(303);
  });

  it("the CLI reset (scripts/admin-password.sh) signs everyone out on the next request, and lifts the sign-in limit", async () => {
    const { cookie } = await signIn(h);
    for (let i = 0; i < 10; i++) await post(h, "/admin/login", { password: `wrong ${i} xxxxxxxx` });
    expect((await post(h, "/admin/login", { password: PASSWORD })).status).toBe(429);
    const child = spawn(path.join(__dirname, "..", "node_modules", ".bin", "ts-node"), ["--transpile-only", "src/devices-cli.ts", "admin-password"], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, SECRETS_DIR: v.secrets },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stdin.end("reset from the host\n");
    expect(await new Promise((resolve) => child.on("exit", resolve))).toBe(0);
    expect(out).toMatch(/admin password set/);
    expect((await get(h, "/admin", cookie)).headers.location).toBe("/admin/login");
    expect((await post(h, "/admin/login", { password: "reset from the host" })).status).toBe(303);
  }, 30_000);

  it("the CLI refuses a short password and changes nothing", async () => {
    const before = fs.readFileSync(adminFile(), "utf-8");
    const child = spawn(path.join(__dirname, "..", "node_modules", ".bin", "ts-node"), ["--transpile-only", "src/devices-cli.ts", "admin-password"], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, SECRETS_DIR: v.secrets },
    });
    child.stdin.end("short\n");
    expect(await new Promise((resolve) => child.on("exit", resolve))).toBe(1);
    expect(fs.readFileSync(adminFile(), "utf-8")).toBe(before);
  }, 30_000);

  it("an unreadable password file closes the admin UI (no sign-in, no new setup)", async () => {
    fs.writeFileSync(adminFile(), "{ broken");
    expect((await get(h, "/admin/login")).status).toBe(500);
    expect((await get(h, "/admin/setup")).status).toBe(500);
    expect((await post(h, "/admin/login", { password: PASSWORD })).status).toBe(500);
  });
});

describe("the limiter", () => {
  it("counts an IPv6 client by its /64, an IPv4-mapped one as IPv4", () => {
    expect(clientKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
    expect(clientKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(clientKey("192.0.2.1")).toBe("192.0.2.1");
    const l = createLoginLimiter(() => 0, () => {});
    for (let i = 0; i < 10; i++) expect(l.attempt(`2001:db8:1:2::${i + 1}`)).toBe(0);
    expect(l.attempt("2001:db8:1:2::ffff")).toBeGreaterThan(0);
    expect(l.attempt("2001:db8:1:3::1")).toBe(0);
  });

  it("keeps at most 10,000 clients", () => {
    let t = 0;
    const l = createLoginLimiter(() => t, () => {});
    for (let i = 0; i < 12_000; i++) {
      t += 1;
      l.attempt(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
      l.forgive(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
    }
    expect(l.size).toBeLessThanOrEqual(10_000);
  });
});

describe("pieces", () => {
  it("html escapes every value, a device name like <script> included, but not nested html", () => {
    const name = `<script>alert("x")</script>&'`;
    expect(html`<td>${name}</td>`.value).toBe("<td>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</td>");
    expect(html`<a title="${name}">${html`<b>${name}</b>`}</a>`.value).toBe(`<a title="${escapeHtml(name)}"><b>${escapeHtml(name)}</b></a>`);
    expect(html`${[name, null, false, undefined, 3]}`.value).toBe(`${escapeHtml(name)}3`);
  });

  it("the password hash verifies the right password only, and refuses a malformed hash", async () => {
    const hash = await hashPassword(PASSWORD);
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword(PASSWORD + " ", hash)).toBe(false);
    expect(await verifyPassword(PASSWORD, "scrypt$x")).toBe(false);
    expect(await verifyPassword("x".repeat(300), hash)).toBe(false);
  });

  it("the setup page token isn't a CSRF field (no session yet), the signed-in pages carry one", async () => {
    h = makeAdmin(v);
    expect((await get(h, "/admin/setup")).text).not.toContain("_csrf");
    const cookie = await setUp(h);
    expect(csrfOf((await get(h, "/admin/password", cookie)).text)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
