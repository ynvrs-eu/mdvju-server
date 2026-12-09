// The admin page driven by real browsers (Playwright): first-start setup,
// sign out, sign in, and a signed-in form on each page. Every other admin
// test sets Origin and cookies by hand; only a browser shows what it really
// sends (a Referrer-Policy of no-referrer made it send "Origin: null").

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import type { Server } from "http";
import * as https from "https";
import type { AddressInfo } from "net";
import * as path from "path";
import { chromium, firefox, webkit, type Browser, type BrowserType } from "playwright";
import { makeVault, type TestVault } from "../support";
import { makeAdmin } from "../admin-support";

const ALL: Record<string, BrowserType> = { chromium, firefox, webkit };
const wanted = (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",").map((s) => s.trim()).filter(Boolean);
const PASSWORD = "a browser test password";

/** A self-signed certificate for localhost, made in `dir` with openssl. */
function selfSigned(dir: string): { key: Buffer; cert: Buffer } {
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

let v: TestVault | undefined;
let server: Server | undefined;
let browser: Browser | undefined;

afterEach(async () => {
  await browser?.close();
  server?.close();
  v?.cleanup();
  browser = server = v = undefined;
});

describe.each(wanted)("%s", (name) => {
  it("setup, sign out, sign in, and a form on every page", async () => {
    v = makeVault({ "Home.md": "# Home\n" });
    const h = makeAdmin(v, { PUBLIC_URL: "" });
    // Over HTTPS, as behind the real proxy (WebKit keeps no Secure cookie
    // on plain http://localhost), with a throwaway self-signed certificate.
    server = https.createServer(selfSigned(v.outside), h.app).listen(0);
    await new Promise((resolve) => server!.once("listening", resolve));
    const base = `https://localhost:${(server.address() as AddressInfo).port}`;
    browser = await ALL[name].launch();
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();

    // First start: every page leads to setup; the address is suggested.
    await page.goto(`${base}/admin`);
    expect(new URL(page.url()).pathname).toBe("/admin/setup");
    expect(await page.inputValue('input[name="publicUrl"]')).toBe(base);
    await page.fill('input[name="code"]', h.setupCode());
    await page.fill('input[name="password"]', PASSWORD);
    await page.fill('input[name="confirm"]', PASSWORD);
    await page.click("text=Set password");
    expect(new URL(page.url()).pathname).toBe("/admin");
    expect(await page.textContent("h1")).toBe("Devices");
    expect(h.rt.config().publicUrl).toBe(base);

    // Sign out (a signed-in POST), then in again.
    await page.click("text=Sign out");
    expect(new URL(page.url()).pathname).toBe("/admin/login");
    await page.fill('input[name="password"]', PASSWORD);
    await page.click("button:has-text('Sign in')");
    expect(new URL(page.url()).pathname).toBe("/admin");

    // Devices: a pairing code, with its QR code.
    await page.click("text=New pairing code");
    expect(await page.textContent("h1")).toBe("Pairing code");
    expect(await page.locator(".qr svg").count()).toBe(1);

    // Sources: add a folder mounted after the start.
    fs.mkdirSync(path.join(h.sourcesDir, "later"));
    await page.goto(`${base}/admin/sources`);
    await page.fill('input[name="name"]', "Later");
    await page.click("text=Add source");
    expect(await page.textContent(".notice")).toContain("Source added");
    expect(h.rt.config().extraSources.map((s) => s.name)).toEqual(["Later"]);

    // Settings: save a value.
    await page.goto(`${base}/admin/settings`);
    await page.fill('input[name="corsOrigin"]', "http://localhost:8081");
    await page.click("button:has-text('Save')");
    expect(await page.textContent(".notice")).toContain("Saved");
    expect(h.rt.config().corsOrigin).toBe("http://localhost:8081");
  });
});
