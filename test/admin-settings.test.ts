// The admin Settings page (src/admin/settings-page.ts): env-locked values,
// validation with the startup messages, the shared token shown once, demo
// settings, all applied without a restart.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as path from "path";
import { PUBLIC_URL_MESSAGE } from "../src/config";
import { makeVault, type TestVault } from "./support";
import { get, makeAdmin, ORIGIN, post, setUp, signIn, type AdminHarness } from "./admin-support";

let v: TestVault;
let h: AdminHarness;
let cookie: string;
let csrf: string;

async function start(env: Record<string, string> = {}) {
  h = makeAdmin(v, env);
  await setUp(h);
  ({ cookie, csrf } = await signIn(h));
}

const form = (url: string, body: Record<string, string> = {}) => post(h, url, { _csrf: csrf, ...body }, cookie);
const settingsFile = () => path.join(v.secrets, "settings.json");
const stored = () => (fs.existsSync(settingsFile()) ? JSON.parse(fs.readFileSync(settingsFile(), "utf-8")).settings : null);

beforeEach(() => {
  v = makeVault({ "Note.md": "# Note\n" });
});

afterEach(() => v.cleanup());

describe("env and the page", () => {
  it("shows where each value comes from; an env value is locked, and a crafted POST can't change it", async () => {
    await start({ TRUST_PROXY: "loopback" });
    const page = (await get(h, "/admin/settings", cookie)).text;
    expect(page).toContain("<code>https://admin.example</code>");
    expect(page).toContain("Set in .env; remove it there to edit here.");
    expect(page).not.toContain('name="publicUrl"');
    expect(page).not.toContain('name="trustProxy"');
    expect(page).toContain('name="corsOrigin"');

    const res = await form("/admin/settings/general", { publicUrl: "https://evil.example", trustProxy: "1", corsOrigin: "http://localhost:8081" });
    expect(res.status).toBe(303);
    expect(h.rt.config().publicUrl).toBe(ORIGIN);
    expect(h.rt.config().trustProxy).toBe("loopback");
    expect(h.rt.config().corsOrigin).toBe("http://localhost:8081");
    expect(stored()).toEqual({ corsOrigin: "http://localhost:8081" });
    expect(h.logs.filter((l) => l.startsWith("admin: settings changed"))).toEqual(["admin: settings changed: CORS_ORIGIN"]);
  });

  it("a saved value applies at once (CORS_ORIGIN headers), and an emptied one is removed from the file", async () => {
    await start({ AUTH_TOKEN: "settings-token" });
    const cors = () => request(h.app).get("/status").set("Origin", "http://localhost:8081").set("Authorization", "Bearer settings-token");
    expect((await cors()).headers["access-control-allow-origin"]).toBeUndefined();
    await form("/admin/settings/general", { corsOrigin: "http://localhost:8081" });
    expect((await cors()).headers["access-control-allow-origin"]).toBe("http://localhost:8081");
    await form("/admin/settings/general", { corsOrigin: "" });
    expect((await cors()).headers["access-control-allow-origin"]).toBeUndefined();
    expect(stored()).toEqual({});
  });

  it("shows the fixed values and the version", async () => {
    await start();
    const page = (await get(h, "/admin/settings", cookie)).text;
    expect(page).toContain(`<code>${v.root}</code>`);
    expect(page).toMatch(/Server version<\/th><td>\d+\.\d+\.\d+/);
  });
});

describe("validation", () => {
  it("an invalid PUBLIC_URL or TRUST_PROXY=true is refused with the startup message and nothing is applied", async () => {
    // PUBLIC_URL saved in the file, not env, so the page may edit it.
    fs.writeFileSync(settingsFile(), JSON.stringify({ version: 1, settings: { publicUrl: ORIGIN } }));
    await start({ PUBLIC_URL: "" });
    expect(h.rt.config().origins.PUBLIC_URL).toBe("file");
    const before = h.rt.config();
    const fileBefore = fs.readFileSync(settingsFile(), "utf-8");
    const badUrl = await form("/admin/settings/general", { publicUrl: "viewer.example" });
    expect(badUrl.status).toBe(400);
    expect(badUrl.text).toContain(PUBLIC_URL_MESSAGE.replace(/'/g, "&#39;"));
    const badProxy = await form("/admin/settings/general", { publicUrl: ORIGIN, trustProxy: "true" });
    expect(badProxy.status).toBe(400);
    expect(badProxy.text).toContain("TRUST_PROXY is not valid");
    // Passes the pattern but isn't a URL: would refuse every form after it.
    const badPort = await form("/admin/settings/general", { publicUrl: "https://admin.example:99999", publicUrlConfirmed: "1" });
    expect(badPort.status).toBe(400);
    expect(badPort.text).toContain("PUBLIC_URL must be");
    expect(h.rt.config()).toBe(before);
    expect(fs.readFileSync(settingsFile(), "utf-8")).toBe(fileBefore);
  });

  it("a PUBLIC_URL other than the page's own address needs the explicit tick, and the typed value stays in the form", async () => {
    fs.writeFileSync(settingsFile(), JSON.stringify({ version: 1, settings: { publicUrl: ORIGIN } }));
    await start({ PUBLIC_URL: "" });
    const refused = await form("/admin/settings/general", { publicUrl: "https://typo.example" });
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("This page is open at https://admin.example, but the address would be https://typo.example");
    expect(refused.text).toContain('name="publicUrlConfirmed"');
    expect(refused.text).toContain('value="https://typo.example"');
    expect(h.rt.config().publicUrl).toBe(ORIGIN);
    // Other settings save as before while PUBLIC_URL stays the same.
    expect((await form("/admin/settings/general", { publicUrl: ORIGIN, corsOrigin: "http://localhost:8081" })).status).toBe(303);
    const ticked = await form("/admin/settings/general", { publicUrl: "https://new.example", publicUrlConfirmed: "1" });
    expect(ticked.status).toBe(303);
    expect(h.rt.config().publicUrl).toBe("https://new.example");
  });
});

describe("the shared token", () => {
  beforeEach(() => start());

  it("is shown once when generated, works at once, and is never on the page again; a reload makes no new one", async () => {
    expect((await request(h.app).get("/status").set("Authorization", "Bearer anything")).status).toBe(401);
    const made = await form("/admin/settings/token/generate");
    expect(made.status).toBe(303);
    expect(made.headers.location).toBe("/admin/shown");
    const res = await get(h, "/admin/shown", cookie);
    const token = /<code>([A-Za-z0-9_-]{43})<\/code>/.exec(res.text)![1];
    // Reloading the page shows nothing again, and the token still works.
    const reload = await get(h, "/admin/shown", cookie);
    expect(reload.status).toBe(303);
    expect(reload.headers.location).toBe("/admin");
    expect(stored().authToken).toBe(token);
    expect((await request(h.app).get("/status").set("Authorization", `Bearer ${token}`)).status).toBe(200);
    const page = (await get(h, "/admin/settings", cookie)).text;
    expect(page).not.toContain(token);
    expect(page).toContain("Set.");
    expect(h.logs.join("\n")).not.toContain(token);
  });

  it("regenerating and removing go through a confirmation page; removed, it's a 401 on the next request", async () => {
    const generate = async () => {
      await form("/admin/settings/token/generate");
      return /<code>([A-Za-z0-9_-]{43})<\/code>/.exec((await get(h, "/admin/shown", cookie)).text)![1];
    };
    const first = await generate();
    expect((await get(h, "/admin/settings/token/generate", cookie)).text).toContain("stops working at once");
    const second = await generate();
    expect(second).not.toBe(first);
    expect((await request(h.app).get("/status").set("Authorization", `Bearer ${first}`)).status).toBe(401);

    expect((await get(h, "/admin/settings/token/remove", cookie)).text).toContain("Remove the token");
    const removed = await form("/admin/settings/token/remove");
    expect(removed.headers.location).toBe("/admin/settings?done=token-removed");
    expect((await request(h.app).get("/status").set("Authorization", `Bearer ${second}`)).status).toBe(401);
    expect(stored().authToken).toBeUndefined();
  });

  it("set in .env, it can't be generated or removed here", async () => {
    v.cleanup();
    v = makeVault();
    await start({ AUTH_TOKEN: "env-token-value" });
    expect((await get(h, "/admin/settings", cookie)).text).not.toContain("env-token-value");
    expect((await form("/admin/settings/token/generate")).status).toBe(409);
    expect((await form("/admin/settings/token/remove")).status).toBe(409);
    expect((await request(h.app).get("/status").set("Authorization", "Bearer env-token-value")).status).toBe(200);
  });
});

describe("demo settings", () => {
  const CODE = "dGhpcyBpcyBhIGRlbW8gY29kZSAxMjM0";

  it("set from the page, the code pairs at once and is shown only on the result page; off turns it off", async () => {
    await start();
    const made = await form("/admin/settings/demo", { demoPairingCode: CODE, demoPairingExpires: "2099-01-01", demoMaxDevices: "3" });
    expect(made.status).toBe(303);
    expect(made.text).not.toContain(CODE);
    expect((await get(h, "/admin/shown", cookie)).text).toContain(CODE);
    expect((await request(h.app).post("/pair").send({ code: CODE })).status).toBe(200);
    const page = (await get(h, "/admin/settings", cookie)).text;
    expect(page).not.toContain(CODE);
    expect(page).toContain("at most 3 demo devices");
    // Saving again with the code field empty keeps the code.
    expect((await form("/admin/settings/demo", { demoPairingExpires: "2099-02-01", demoMaxDevices: "3" })).status).toBe(303);
    expect(h.rt.config().demoPairing?.code).toBe(CODE);
    expect((await form("/admin/settings/demo/off")).status).toBe(303);
    expect(h.rt.config().demoPairing).toBeNull();
    expect((await request(h.app).post("/pair").send({ code: CODE })).status).toBe(401);
  });

  it("an invalid demo code is refused with the startup message, without the code in it", async () => {
    await start();
    const res = await form("/admin/settings/demo", { demoPairingCode: "short-code", demoPairingExpires: "2099-01-01" });
    expect(res.status).toBe(400);
    expect(res.text).toContain("DEMO_PAIRING_CODE must be");
    expect(res.text).not.toContain("short-code");
    expect(h.rt.config().demoPairing).toBeNull();
  });
});
