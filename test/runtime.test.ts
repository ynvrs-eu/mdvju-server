// The configuration from env and settings.json (src/config.ts), the
// settings file (src/settings.ts), and the running server's outer app
// with its swappable API app (src/runtime.ts).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as path from "path";
import { ConfigError, PUBLIC_URL_MESSAGE, resolveConfig } from "../src/config";
import { createRuntime } from "../src/runtime";
import { emptySettings, openSettingsStore, SettingsFileError, type SettingsFile } from "../src/settings";
import { makeVault, ROUTES, type TestVault } from "./support";

const TOKEN = "runtime-test-token";
let v: TestVault;
let sourcesDir: string;

beforeEach(() => {
  v = makeVault({ "Note.md": "# Note\n\n- [ ] task\n", "pic.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
  sourcesDir = path.join(path.dirname(v.root), "sources");
  fs.mkdirSync(sourcesDir);
});

afterEach(() => v.cleanup());

const baseEnv = () => ({ VAULT_ROOT: v.root, SECRETS_DIR: v.secrets, SOURCES_DIR: sourcesDir });
const withSettings = (settings: SettingsFile["settings"], sources?: SettingsFile["sources"]): SettingsFile => ({ version: 1, settings, ...(sources ? { sources } : {}) });
const quiet = { log: () => {}, warn: () => {}, indexTtlMs: 0 };

describe("resolveConfig", () => {
  it("takes a value from env when set, else from the file, else the default, and says where from", () => {
    const r = resolveConfig(
      { ...baseEnv(), PUBLIC_URL: "https://env.example", CORS_ORIGIN: "" },
      withSettings({ publicUrl: "https://file.example", corsOrigin: "http://localhost:8081", trustProxy: "loopback" }),
    );
    expect(r.publicUrl).toBe("https://env.example");
    expect(r.origins.PUBLIC_URL).toBe("env");
    // "" in env (compose's ${X:-}) counts as unset.
    expect(r.corsOrigin).toBe("http://localhost:8081");
    expect(r.origins.CORS_ORIGIN).toBe("file");
    expect(r.trustProxy).toBe("loopback");
    expect(r.origins.AUTH_TOKEN).toBe("default");
    expect(r.authToken).toBe("");
  });

  it("refuses invalid values with the startup messages, whether from env or the file", () => {
    for (const [env, file, message] of [
      [{ PUBLIC_URL: "viewer.example" }, {}, PUBLIC_URL_MESSAGE],
      [{}, { publicUrl: "https://viewer.example:99999" }, PUBLIC_URL_MESSAGE],
      [{}, { publicUrl: "https://a@b.example" }, PUBLIC_URL_MESSAGE],
      [{ TRUST_PROXY: "true" }, {}, "TRUST_PROXY is not valid"],
      [{}, { trustProxy: "true" }, "TRUST_PROXY is not valid"],
      [{ DEMO_PAIRING_CODE: "short", DEMO_PAIRING_EXPIRES: "2030-01-01" }, {}, "DEMO_PAIRING_CODE must be"],
      [{ DEMO_PAIRING_CODE: "x".repeat(30) }, {}, "together (only one is set)"],
      [{ VAULT_ROOT: " " }, {}, "VAULT_ROOT is not set"],
    ] as const) {
      expect(() => resolveConfig({ ...baseEnv(), ...env }, withSettings(file)), JSON.stringify([env, file])).toThrow(message);
    }
    expect(() => resolveConfig({ ...baseEnv(), TRUST_PROXY: "true" }, emptySettings())).toThrow(ConfigError);
  });

  it("refuses a TRUST_PROXY that trusts public addresses wholesale; a hop count, a named range or one proxy address is fine", () => {
    // (0.0.0.0/0 itself Express refuses already.)
    for (const bad of ["0.0.0.0/1,128.0.0.0/1", "0.0.0.0/2,64.0.0.0/2,128.0.0.0/1", "::/1,8000::/1,0.0.0.0/1,128.0.0.0/1"]) {
      expect(() => resolveConfig({ ...baseEnv(), TRUST_PROXY: bad }, emptySettings()), bad).toThrow(/trusts any address/);
    }
    for (const ok of ["1", "2", "loopback", "uniquelocal", "203.0.113.5", "172.18.0.1/16"]) {
      expect(resolveConfig({ ...baseEnv(), TRUST_PROXY: ok }, emptySettings()).trustProxy, ok).toBe(ok);
    }
  });

  it("CORS_ORIGIN must be one origin: refused from the file, a warning from .env", () => {
    for (const bad of ["*", "http://localhost:8081/", "http://localhost:8081/app", "localhost:8081", "junk"]) {
      expect(() => resolveConfig(baseEnv(), withSettings({ corsOrigin: bad })), bad).toThrow(/CORS_ORIGIN must be one browser origin/);
      const fromEnv = resolveConfig({ ...baseEnv(), CORS_ORIGIN: bad }, emptySettings());
      expect(fromEnv.corsOrigin).toBe(bad);
      expect(fromEnv.warnings.join("\n")).toMatch(/CORS_ORIGIN must be one browser origin/);
    }
    expect(resolveConfig(baseEnv(), withSettings({ corsOrigin: "https://app.example:8443" })).corsOrigin).toBe("https://app.example:8443");
  });

  it("without PUBLIC_URL it resolves: the server starts, pairing waits for it", () => {
    expect(resolveConfig(baseEnv(), emptySettings()).publicUrl).toBeUndefined();
  });

  it("with no sources list, every subfolder of SOURCES_DIR is a source, as before", () => {
    fs.mkdirSync(path.join(sourcesDir, "Work"));
    fs.mkdirSync(path.join(sourcesDir, "Archive"));
    const r = resolveConfig(baseEnv(), emptySettings());
    expect(r.sourcesListed).toBe(false);
    expect(r.extraSources.map((s) => s.name)).toEqual(["Archive", "Work"]);
  });

  it("with a sources list, only its entries, under their own names; an unknown type or a missing folder is skipped with a warning", () => {
    fs.mkdirSync(path.join(sourcesDir, "work-notes"));
    fs.mkdirSync(path.join(sourcesDir, "unlisted"));
    const r = resolveConfig(
      baseEnv(),
      withSettings({}, [
        { type: "folder", name: "Work", folder: "work-notes" },
        { type: "git", name: "Repo", url: "https://example.invalid/repo.git" },
        { type: "folder", name: "Gone", folder: "not-there" },
      ]),
    );
    expect(r.sourcesListed).toBe(true);
    expect(r.extraSources).toEqual([{ name: "Work", root: path.join(sourcesDir, "work-notes") }]);
    expect(r.warnings.join("\n")).toMatch(/skipped "Repo": .*source type "git"/);
    expect(r.warnings.join("\n")).toMatch(/skipped "Gone": .*doesn't exist/);
  });

  it("refuses a list with an invalid or duplicate name, and skips a folder outside SOURCES_DIR", () => {
    fs.mkdirSync(path.join(sourcesDir, "a"));
    expect(() => resolveConfig(baseEnv(), withSettings({}, [{ type: "folder", name: ".hidden", folder: "a" }]))).toThrow(/may not start with "\."/);
    expect(() =>
      resolveConfig(baseEnv(), withSettings({}, [{ type: "folder", name: "A", folder: "a" }, { type: "folder", name: "A", folder: "a" }])),
    ).toThrow(/used twice/);
    fs.symlinkSync(v.outside, path.join(sourcesDir, "escape"), "dir");
    for (const folder of ["../vault", "escape", "..", "a/b"]) {
      const r = resolveConfig(baseEnv(), withSettings({}, [{ type: "folder", name: "X", folder }]));
      expect(r.extraSources, folder).toEqual([]);
    }
  });
});

describe("settings file", () => {
  it("is written 0600 under its lock and read back; a malformed file is an error, never read as empty", async () => {
    const store = openSettingsStore(v.secrets);
    expect(store.read()).toEqual(emptySettings());
    await store.update((f) => ({ data: { ...f, settings: { corsOrigin: "http://x.example" } }, result: null }));
    expect(fs.statSync(store.file).mode & 0o777).toBe(0o600);
    expect(store.read().settings.corsOrigin).toBe("http://x.example");
    expect(fs.existsSync(`${store.file}.lock`)).toBe(false);
    fs.writeFileSync(store.file, "{ nope");
    expect(() => store.read()).toThrow(SettingsFileError);
    fs.writeFileSync(store.file, JSON.stringify({ version: 1, settings: { bogus: "1" } }));
    expect(() => store.read()).toThrow(/unknown setting/);
  });

  it("is never readable by others: the temp file is made 0600, and a looser existing file is tightened", async () => {
    const store = openSettingsStore(v.secrets);
    const modes: number[] = [];
    const watcher = fs.watch(v.secrets, (_e, name) => {
      try {
        if (name && name.endsWith(".tmp")) modes.push(fs.statSync(path.join(v.secrets, name)).mode & 0o777);
      } catch {
        // renamed away already
      }
    });
    try {
      fs.writeFileSync(store.file, JSON.stringify(emptySettings()), { mode: 0o644 });
      fs.chmodSync(store.file, 0o644);
      await store.update((f) => ({ data: { ...f, settings: { authToken: "x".repeat(40) } }, result: null }));
      expect(fs.statSync(store.file).mode & 0o777).toBe(0o600);
    } finally {
      watcher.close();
    }
    expect(modes.every((m) => m === 0o600)).toBe(true);
  });

  it("a malformed file stops the runtime from starting", () => {
    fs.writeFileSync(path.join(v.secrets, "settings.json"), "[]");
    expect(() => createRuntime(baseEnv(), quiet)).toThrow(SettingsFileError);
  });
});

describe("runtime", () => {
  it("with no devices and no token, every API route is 401 and /health is 200", async () => {
    const { app } = createRuntime(baseEnv(), quiet);
    for (const r of ROUTES) {
      const res = await request(app)[r.method](r.url).query(r.query ?? {}).send(r.body);
      expect(res.status, r.url).toBe(401);
    }
    expect((await request(app).get("/health")).status).toBe(200);
  });

  it("refuses to make a pairing code without PUBLIC_URL, and makes one once it's saved", async () => {
    const rt = createRuntime(baseEnv(), quiet);
    const { code } = await rt.devices.createPairingCode("Phone", "cli");
    const token = (await request(rt.app).post("/pair").send({ code })).body.refreshToken;
    const refused = await request(rt.app).post("/pairing-codes").set("Authorization", `Bearer ${token}`).send({});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/PUBLIC_URL/);
    await rt.save((f) => ({ ...f, settings: { ...f.settings, publicUrl: "https://viewer.example" } }));
    const made = await request(rt.app).post("/pairing-codes").set("Authorization", `Bearer ${token}`).send({});
    expect(made.status).toBe(200);
    expect(made.body.link).toContain(encodeURIComponent("https://viewer.example"));
  });

  it("an invalid save throws, writes nothing and swaps nothing", async () => {
    const rt = createRuntime({ ...baseEnv(), AUTH_TOKEN: TOKEN }, quiet);
    const before = rt.config();
    await expect(rt.save((f) => ({ ...f, settings: { publicUrl: "not a url" } }))).rejects.toThrow(PUBLIC_URL_MESSAGE);
    expect(fs.existsSync(rt.settings.file)).toBe(false);
    expect(rt.config()).toBe(before);
  });

  it("a save applies at once: the next request sees the new sources", async () => {
    fs.mkdirSync(path.join(sourcesDir, "work"));
    fs.writeFileSync(path.join(sourcesDir, "work", "W.md"), "# W\n");
    const rt = createRuntime({ ...baseEnv(), AUTH_TOKEN: TOKEN }, quiet);
    const tree = async () => (await request(rt.app).get("/tree").set("Authorization", `Bearer ${TOKEN}`)).body.folders;
    expect(await tree()).toEqual(["work"]);
    await rt.save((f) => ({ ...f, sources: [{ type: "folder", name: "Job", folder: "work" }] }));
    expect(await tree()).toEqual(["Job"]);
  });

  it("a request in flight during a swap completes on the old app", async () => {
    const SIZE = 16 * 1024 * 1024;
    v.put("big.gif", Buffer.alloc(SIZE, 1));
    fs.mkdirSync(path.join(sourcesDir, "work"));
    const rt = createRuntime({ ...baseEnv(), AUTH_TOKEN: TOKEN }, quiet);
    const server = rt.app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      const received = await new Promise<number>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/attachment?path=big.gif`, { agent: false, headers: { Authorization: `Bearer ${TOKEN}` } }, (res) => {
            let bytes = 0;
            res.on("data", (chunk: Buffer) => (bytes += chunk.length));
            res.once("data", () => {
              res.pause();
              void rt.save((f) => ({ ...f, sources: [] })).then(() => res.resume(), reject);
            });
            res.on("end", () => resolve(bytes));
          })
          .on("error", reject);
      });
      expect(received).toBe(SIZE);
      expect((await request(rt.app).get("/tree").set("Authorization", `Bearer ${TOKEN}`)).body.folders).toEqual([]);
    } finally {
      server.close();
    }
  });

  it('TRUST_PROXY "1" is a hop count: each client behind the proxy has its own /pair limit, and the admin page sees https', async () => {
    const rt = createRuntime({ ...baseEnv(), TRUST_PROXY: "1", ADMIN_UI: "on" }, quiet);
    for (let i = 0; i < 10; i++) {
      expect((await request(rt.app).post("/pair").set("X-Forwarded-For", "198.51.100.1").send({ code: `wrong-${i}` })).status).toBe(401);
    }
    expect((await request(rt.app).post("/pair").set("X-Forwarded-For", "198.51.100.1").send({ code: "again" })).status).toBe(429);
    // Another client behind the same proxy isn't blocked.
    expect((await request(rt.app).post("/pair").set("X-Forwarded-For", "198.51.100.2").send({ code: "x" })).status).toBe(401);
    // The outer app (the admin page) sees the proxy's https: no "isn't on HTTPS" warning.
    const setup = await request(rt.app).get("/admin/setup").set("X-Forwarded-Proto", "https").set("Host", "notes.example");
    expect(setup.text).not.toContain("isn&#39;t on HTTPS");
  });

  it("a listed source that's a link inside SOURCES_DIR is fixed to where it pointed when checked: swapping the link later doesn't lead out", async () => {
    fs.mkdirSync(path.join(sourcesDir, "real"));
    fs.writeFileSync(path.join(sourcesDir, "real", "inside.md"), "# Inside\n");
    fs.writeFileSync(path.join(v.outside, "secret.md"), "# Outside\n");
    fs.symlinkSync(path.join(sourcesDir, "real"), path.join(sourcesDir, "link"), "dir");
    fs.writeFileSync(path.join(v.secrets, "settings.json"), JSON.stringify({ version: 1, settings: {}, sources: [{ type: "folder", name: "Work", folder: "link" }] }));
    const rt = createRuntime({ ...baseEnv(), AUTH_TOKEN: TOKEN }, quiet);
    expect(rt.config().extraSources[0].root).toBe(fs.realpathSync(path.join(sourcesDir, "real")));
    const file = (p: string) => request(rt.app).get("/file").query({ path: p }).set("Authorization", `Bearer ${TOKEN}`);
    expect((await file("Work/inside.md")).status).toBe(200);
    fs.unlinkSync(path.join(sourcesDir, "link"));
    fs.symlinkSync(v.outside, path.join(sourcesDir, "link"), "dir");
    expect((await file("Work/secret.md")).status).toBe(404);
    expect((await file("Work/inside.md")).status).toBe(200);
  });

  it("the /pair rate limit survives a swap", async () => {
    const rt = createRuntime(baseEnv(), quiet);
    for (let i = 0; i < 10; i++) expect((await request(rt.app).post("/pair").send({ code: `wrong-${i}` })).status).toBe(401);
    await rt.save((f) => ({ ...f, settings: { corsOrigin: "http://x.example" } }));
    expect((await request(rt.app).post("/pair").send({ code: "wrong-again" })).status).toBe(429);
  });

  it("last-seen kept in memory survives a swap", async () => {
    const rt = createRuntime(baseEnv(), quiet);
    const { code } = await rt.devices.createPairingCode("Phone", "cli");
    const paired = (await request(rt.app).post("/pair").send({ code })).body;
    await request(rt.app).get("/status").set("Authorization", `Bearer ${paired.refreshToken}`);
    const seen = rt.devices.list()[0].lastSeenAt;
    expect(seen).not.toBeNull();
    await rt.save((f) => f);
    expect(rt.devices.list()[0].lastSeenAt).toBe(seen);
  });
});

it("the server starts without PUBLIC_URL and says pairing waits for it", async () => {
  const child = spawn(path.join(__dirname, "..", "node_modules", ".bin", "ts-node"), ["--transpile-only", "src/server.ts"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, ...baseEnv(), AUTH_TOKEN: "", PUBLIC_URL: "", PORT: "0" },
  });
  try {
    const out = await new Promise<string>((resolve, reject) => {
      let text = "";
      const timer = setTimeout(() => reject(new Error(`no start: ${text}`)), 20_000);
      const collect = (d: Buffer) => {
        text += d.toString();
        if (text.includes("PUBLIC_URL is not set")) {
          clearTimeout(timer);
          resolve(text);
        }
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("exit", () => reject(new Error(`exited: ${text}`)));
    });
    expect(out).toMatch(/listening on :\d+/);
    expect(out).toMatch(/no devices yet/);
  } finally {
    child.kill();
  }
}, 60_000);
