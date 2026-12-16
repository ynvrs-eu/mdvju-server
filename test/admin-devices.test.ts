// The admin Devices page (src/admin/devices-page.ts): listing, pairing
// codes with link and QR code, and revoking with a confirmation step.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as path from "path";
import { parsePairLink } from "../shared/pair-link";
import { makeVault, type TestVault } from "./support";
import { get, makeAdmin, post, setUp, signIn, type AdminHarness } from "./admin-support";

let v: TestVault;
let h: AdminHarness;
let cookie: string;
let csrf: string;

beforeEach(async () => {
  v = makeVault({ "Note.md": "# Note\n" });
  h = makeAdmin(v);
  await setUp(h);
  ({ cookie, csrf } = await signIn(h));
});

afterEach(() => v.cleanup());

/** The pairing link on a pairing-code page. */
const linkOf = (page: string) => /<code>(https:\/\/mdvju\.app\/pair#[^<]+)<\/code>/.exec(page)![1].replace(/&amp;/g, "&");

async function pairFromUi(name: string, deviceName?: string) {
  const made = await post(h, "/admin/pairing-code", { _csrf: csrf, name }, cookie);
  expect(made.status).toBe(303);
  expect(made.headers.location).toBe("/admin/shown");
  const res = await get(h, "/admin/shown", cookie);
  expect(res.status).toBe(200);
  const link = parsePairLink(linkOf(res.text))!;
  const paired = await request(h.app).post("/pair").send({ code: link.code, ...(deviceName ? { deviceName } : {}) });
  expect(paired.status).toBe(200);
  return { page: res.text, link, paired: paired.body as { deviceId: string; refreshToken: string; name: string } };
}

describe("pairing codes", () => {
  it("a code made in the UI pairs via POST /pair, as the server's own (pairedBy cli)", async () => {
    const { page, link, paired } = await pairFromUi("iPad");
    expect(link.backend).toBe("https://admin.example");
    expect(link.name).toBe("iPad");
    expect(page).toContain("<svg");
    expect(page).toMatch(/until \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    expect(paired.name).toBe("iPad");
    const device = h.rt.devices.list().find((d) => d.id === paired.deviceId)!;
    expect(device.pairedBy).toBe("cli");
    // Single use.
    expect((await request(h.app).post("/pair").send({ code: link.code })).status).toBe(401);
    expect(h.logs.join("\n")).toMatch(/admin: pairing code made for "iPad"/);
    expect(h.logs.join("\n")).not.toContain(link.code);
  });

  it("without PUBLIC_URL the page sends to Settings and a crafted POST makes no code", async () => {
    v.cleanup();
    v = makeVault();
    h = makeAdmin(v, { PUBLIC_URL: "" });
    const res = await post(h, "/admin/setup", { code: h.setupCode(), password: "correct horse battery", confirm: "correct horse battery", publicUrl: "" }, "", "http://127.0.0.1").set("Host", "127.0.0.1");
    expect(res.status).toBe(303);
    const c = res.headers["set-cookie"][0].split(";")[0];
    const page = await get(h, "/admin", c);
    expect(page.text).toContain("Set the server's address (PUBLIC_URL)");
    const token = /name="_csrf" value="([^"]+)"/.exec(page.text)![1];
    const made = await post(h, "/admin/pairing-code", { _csrf: token }, c, "http://127.0.0.1").set("Host", "127.0.0.1");
    expect(made.status).toBe(409);
    expect(fs.existsSync(path.join(v.secrets, "devices.json"))).toBe(false);
  });
});

describe("the list", () => {
  it("shows active devices with who paired them, never a token or hash; revoked ones only when asked", async () => {
    const a = await pairFromUi("Phone");
    const b = await pairFromUi("Tablet");
    const page = (await get(h, "/admin", cookie)).text;
    expect(page).toContain("Phone");
    expect(page).toContain("Tablet");
    expect(page).toContain("the server");
    const file = fs.readFileSync(path.join(v.secrets, "devices.json"), "utf-8");
    for (const d of JSON.parse(file).devices) expect(page).not.toContain(d.tokenHash);
    for (const p of [a, b]) expect(page).not.toContain(p.paired.refreshToken);

    await h.rt.devices.revoke(b.paired.deviceId);
    expect((await get(h, "/admin", cookie)).text).not.toContain("Tablet");
    const all = (await get(h, "/admin?revoked=1", cookie)).text;
    expect(all).toContain("Tablet");
    expect(all).toMatch(/revoked \d{4}-/);
  });

  it("renders a hostile device name escaped", async () => {
    const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>`;
    await pairFromUi("", evil);
    const page = (await get(h, "/admin", cookie)).text;
    expect(page).not.toContain("<script>alert(1)");
    expect(page).not.toContain("<img src=x");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("tags demo devices", async () => {
    const { code } = await h.rt.devices.createPairingCode(null, "cli");
    await request(h.app).post("/pair").send({ code });
    // Mark it demo directly in the file, as the demo server's code does.
    const file = path.join(v.secrets, "devices.json");
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    data.devices[0].demo = true;
    fs.writeFileSync(file, JSON.stringify(data));
    expect((await get(h, "/admin", cookie)).text).toContain('<span class="tag">demo</span>');
  });
});

describe("revoking", () => {
  it("asks first; the confirmed revoke makes that device's next API call a 401", async () => {
    const { paired } = await pairFromUi("Phone");
    const auth = { Authorization: `Bearer ${paired.refreshToken}` };
    expect((await request(h.app).get("/status").set(auth)).status).toBe(200);

    const confirm = await get(h, `/admin/devices/${paired.deviceId}/revoke`, cookie);
    expect(confirm.status).toBe(200);
    expect(confirm.text).toContain("Revoke <strong>Phone</strong>?");
    // Only the confirmation page; nothing revoked yet.
    expect((await request(h.app).get("/status").set(auth)).status).toBe(200);

    const done = await post(h, `/admin/devices/${paired.deviceId}/revoke`, { _csrf: csrf }, cookie);
    expect(done.status).toBe(303);
    expect(done.headers.location).toBe("/admin?done=revoked");
    expect((await request(h.app).get("/status").set(auth)).status).toBe(401);
    expect(h.logs.join("\n")).toMatch(new RegExp(`admin: revoked device ${paired.deviceId} "Phone"`));
  });

  it("refuses a revoke without the CSRF token, and an unknown device is a 404", async () => {
    const { paired } = await pairFromUi("Phone");
    expect((await post(h, `/admin/devices/${paired.deviceId}/revoke`, {}, cookie)).status).toBe(403);
    expect(h.rt.devices.list()[0].revokedAt).toBeNull();
    expect((await post(h, "/admin/devices/nope/revoke", { _csrf: csrf }, cookie)).status).toBe(404);
    expect((await get(h, "/admin/devices/nope/revoke", cookie)).status).toBe(404);
  });
});
