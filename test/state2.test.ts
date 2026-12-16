// Home and favourites in .mdvju/state2.json (src/viewer-state.ts):
// canonical paths ("<id>/<path>"), made once from 1.2's state.json, which
// this server never writes, so a 1.2 server on the same vault keeps
// working. And shared/source-paths.ts legacyToSourcePath, over the vectors
// the app shares (test/vectors/source-paths/).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as path from "path";
import { legacyToSourcePath, type LegacyLayout } from "../shared/source-paths";
import { createRuntime, prepareViewerState, type Runtime } from "../src/runtime";
import { ConflictError } from "../src/atomic-write";
import { migrateViewerStateDir, readStoredState, seedStoredState, updateStoredState } from "../src/viewer-state";
import { makeVault, type TestVault } from "./support";
import { v120 } from "./v1.2.0";

const TOKEN = "state2-token";
const STATE = ".mdvju/state.json";
const STATE2 = ".mdvju/state2.json";

describe("legacyToSourcePath (test/vectors/source-paths)", () => {
  const dir = path.resolve(__dirname, "vectors/source-paths");
  const cases = fs.readdirSync(dir).flatMap((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { id: string; name: string; path: string; layout: LegacyLayout; expected: string }[]);
  it("loads the shared cases", () => expect(cases.length).toBeGreaterThan(0));
  for (const c of cases) {
    it(`${c.id}: ${c.name}`, () => expect(legacyToSourcePath(c.path, c.layout)).toBe(c.expected));
  }
});

let v: TestVault;
let sourcesDir: string;
let out: string[];

beforeEach(() => {
  v = makeVault({ "Home.md": "# Home\n", "Notes/A.md": "# A\n", "Work/Own.md": "# the vault's own Work\n" });
  sourcesDir = path.join(path.dirname(v.root), "sources");
  fs.mkdirSync(path.join(sourcesDir, "Work"), { recursive: true });
  v.put("W.md", "# W\n", path.join(sourcesDir, "Work"));
  out = [];
});

afterEach(() => v.cleanup());

const env = (extra: Record<string, string> = {}) => ({ VAULT_ROOT: v.root, SECRETS_DIR: v.secrets, SOURCES_DIR: sourcesDir, AUTH_TOKEN: TOKEN, ...extra });

/** A server as `npm start` makes it: the runtime, then the startup's state steps. */
function start(extra: Record<string, string> = {}): Runtime {
  const rt = createRuntime(env(extra), { log: (l) => out.push(l), warn: (l) => out.push(l), indexTtlMs: 0 });
  const line = (l: string) => out.push(l);
  prepareViewerState(rt.config(), { log: line, warn: line, error: line });
  return rt;
}

const get = (rt: Runtime, url: string) => request(rt.app).get(url).set("Authorization", `Bearer ${TOKEN}`);
const post = (rt: Runtime, url: string, body: object) => request(rt.app).post(url).send(body).set("Authorization", `Bearer ${TOKEN}`);
const stored = (rel: string) => JSON.parse(v.read(rel));
const fingerprint = (rel: string) => {
  const full = path.join(v.root, rel);
  return { bytes: fs.readFileSync(full).toString("base64"), mtimeMs: fs.statSync(full).mtimeMs };
};

/** 1.2.0's state.json: Work/W.md was in the extra source "Work", the rest in the vault. */
const LEGACY = JSON.stringify({ homePath: "Work/W.md", favourites: ["Notes/A.md", "Workshop/X.md", "/Work//W.md"] }, null, 2) + "\n";

describe("seeding state2.json from 1.2's state.json", () => {
  it("maps each path as 1.2.0 located it, and the API answers in the current layout", async () => {
    v.put(STATE, LEGACY);
    const rt = start();
    expect(stored(STATE2)).toEqual({ homePath: "Work/W.md", favourites: ["vault/Notes/A.md", "vault/Workshop/X.md", "Work/W.md"] });
    expect(out.some((l) => l.includes("copied from .mdvju/state.json to .mdvju/state2.json"))).toBe(true);
    expect((await get(rt, "/state")).body).toEqual({ homePath: "Work/W.md", favourites: ["vault/Notes/A.md", "vault/Workshop/X.md", "Work/W.md"] });
  });

  it("with one source, nothing looks different: the same paths, without a prefix", async () => {
    fs.rmSync(path.join(sourcesDir, "Work"), { recursive: true });
    v.put(STATE, JSON.stringify({ homePath: "Home.md", favourites: ["Notes/A.md", "Work/Own.md"] }));
    const rt = start();
    expect(stored(STATE2)).toEqual({ homePath: "vault/Home.md", favourites: ["vault/Notes/A.md", "vault/Work/Own.md"] });
    expect((await get(rt, "/state")).body).toEqual({ homePath: "Home.md", favourites: ["Notes/A.md", "Work/Own.md"] });
  });

  it("runs once: an existing state2.json is never seeded again, and a later change to state.json is ignored", async () => {
    v.put(STATE, LEGACY);
    start();
    const first = fingerprint(STATE2);
    v.put(STATE, JSON.stringify({ homePath: "Notes/A.md", favourites: [] }));
    const rt = start();
    expect(fingerprint(STATE2)).toEqual(first);
    expect((await get(rt, "/state")).body.homePath).toBe("Work/W.md");
  });

  it("seeds nothing without a state.json, and nothing from a corrupt one; writes refuse until it's fixed", async () => {
    let rt = start();
    expect(fs.existsSync(path.join(v.root, STATE2))).toBe(false);
    v.put(STATE, "{not json");
    rt = start();
    expect(fs.existsSync(path.join(v.root, STATE2))).toBe(false);
    expect(out.some((l) => l.includes("can't be read"))).toBe(true);
    expect((await get(rt, "/state")).body).toEqual({ homePath: null, favourites: [] });
    expect((await post(rt, "/home", { path: "vault/Home.md" })).status).toBe(500);
    expect(v.read(STATE)).toBe("{not json");
    expect(fs.existsSync(path.join(v.root, STATE2))).toBe(false);
  });

  it("a corrupt state2.json is never written over", async () => {
    v.put(STATE2, "{broken");
    const rt = start();
    expect((await post(rt, "/favourites/toggle", { path: "vault/Home.md" })).status).toBe(500);
    expect((await post(rt, "/home", { path: "vault/Home.md" })).status).toBe(500);
    expect(v.read(STATE2)).toBe("{broken");
    expect((await get(rt, "/state")).body).toEqual({ homePath: null, favourites: [] });
  });
});

describe("seeding maps 1.2 names, not today's ids", () => {
  it("a 1.2 source folder named like the vault, now vault-2: its paths go to vault-2", async () => {
    fs.renameSync(path.join(sourcesDir, "Work"), path.join(sourcesDir, "vault"));
    v.put(STATE, JSON.stringify({ homePath: "vault/W.md", favourites: ["Notes/A.md"] }));
    const rt = start();
    expect(rt.config().sources.map((s) => s.id)).toEqual(["vault", "vault-2"]);
    expect(stored(STATE2)).toEqual({ homePath: "vault-2/W.md", favourites: ["vault/Notes/A.md"] });
    expect((await get(rt, "/file?path=vault-2/W.md")).status).toBe(200);
  });

  it("a listed source whose id isn't its folder's name: mapped by the folder", () => {
    fs.renameSync(path.join(sourcesDir, "Work"), path.join(sourcesDir, "work-notes"));
    v.put(STATE, JSON.stringify({ homePath: "work-notes/W.md", favourites: ["Work/Own.md"] }));
    v.put("settings.json", JSON.stringify({ version: 1, settings: {}, sources: [{ id: "vault", type: "folder", vault: true }, { id: "Work", type: "folder", folder: "work-notes" }] }), v.secrets);
    start();
    expect(stored(STATE2)).toEqual({ homePath: "Work/W.md", favourites: ["vault/Work/Own.md"] });
  });

  it("a listed source not mounted at the first start: no seeding until it is, said in the log; then mapped to it", async () => {
    v.put(STATE, LEGACY);
    v.put("settings.json", JSON.stringify({ version: 1, settings: {}, sources: [{ id: "vault", type: "folder", vault: true }, { id: "Work", type: "folder", folder: "Work" }] }), v.secrets);
    fs.renameSync(path.join(sourcesDir, "Work"), path.join(path.dirname(v.root), "Work-aside"));
    let rt = start();
    expect(fs.existsSync(path.join(v.root, STATE2))).toBe(false);
    expect(out.some((l) => l.includes('waiting for the sources "Work"'))).toBe(true);
    // Meanwhile the API maps through the configured list, the missing source included: hidden, not moved into the vault.
    expect((await get(rt, "/state")).body).toEqual({ homePath: null, favourites: ["Notes/A.md", "Workshop/X.md"] });

    fs.renameSync(path.join(path.dirname(v.root), "Work-aside"), path.join(sourcesDir, "Work"));
    rt = start();
    expect(stored(STATE2)).toEqual({ homePath: "Work/W.md", favourites: ["vault/Notes/A.md", "vault/Workshop/X.md", "Work/W.md"] });
  });
});

describe("two servers on one synced vault", () => {
  it("a state2.json changed between the read and the write throws ConflictError, and the other change is kept", () => {
    const layout = { primary: "vault", names: {} };
    updateStoredState(v.root, layout, () => ({ homePath: "vault/Home.md", favourites: [] }));
    const other = { homePath: "Work/W.md", favourites: [] };
    expect(() =>
      updateStoredState(v.root, layout, (state) => {
        // Another server writes between this read and this write.
        const later = new Date(Date.now() + 5000);
        fs.writeFileSync(path.join(v.root, STATE2), JSON.stringify(other));
        fs.utimesSync(path.join(v.root, STATE2), later, later);
        return { ...state, favourites: ["vault/Notes/A.md"] };
      }),
    ).toThrow(ConflictError);
    expect(stored(STATE2)).toEqual(other);
  });
});

describe("state.json is never written", () => {
  it("stays byte for byte the same, with the same mtime, through startup, seeding, every write path and a source change", async () => {
    v.put(STATE, LEGACY);
    const past = new Date(Date.UTC(2026, 0, 1));
    fs.utimesSync(path.join(v.root, STATE), past, past);
    const before = fingerprint(STATE);
    const rt = start();
    expect((await post(rt, "/home", { path: "vault/Home.md" })).status).toBe(200);
    expect((await post(rt, "/favourites/toggle", { path: "Work/W.md" })).status).toBe(200);
    expect((await post(rt, "/favourites/toggle", { path: "vault/Notes/A.md" })).status).toBe(200);
    await rt.save((f) => ({ ...f, sources: [{ id: "vault", type: "folder", vault: true }] }));
    expect((await post(rt, "/home", { path: "Notes/A.md" })).status).toBe(200);
    start();
    expect(fingerprint(STATE)).toEqual(before);
  });

  it("a 1.2.0 server started on the vault afterwards reads its home and favourites as before", async () => {
    v.put(STATE, LEGACY);
    const rt = start();
    await post(rt, "/home", { path: "vault/Home.md" });
    await post(rt, "/favourites/toggle", { path: "vault/Notes/A.md" });
    const { createApp } = await v120();
    const old = createApp({ vaultRoot: v.root, secretsDir: v.secrets, authToken: TOKEN, indexTtlMs: 0, extraSources: [{ name: "Work", root: path.join(sourcesDir, "Work") }] });
    const res = await request(old).get("/state").set("Authorization", `Bearer ${TOKEN}`);
    expect(res.body).toEqual(JSON.parse(LEGACY));
    // And it still writes its own file, which this server then ignores.
    expect((await request(old).post("/home").send({ path: "Notes/A.md" }).set("Authorization", `Bearer ${TOKEN}`)).status).toBe(200);
    expect((await get(rt, "/state")).body.homePath).toBe("vault/Home.md");
  });
});

describe("the source count changes", () => {
  it("1 → 2 → 1 sources changes only the API's view; state2.json isn't rewritten", async () => {
    fs.renameSync(path.join(sourcesDir, "Work"), path.join(path.dirname(v.root), "Work-aside"));
    let rt = start();
    await post(rt, "/home", { path: "Notes/A.md" });
    await post(rt, "/favourites/toggle", { path: "Home.md" });
    const file = fingerprint(STATE2);
    expect(stored(STATE2)).toEqual({ homePath: "vault/Notes/A.md", favourites: ["vault/Home.md"] });

    fs.renameSync(path.join(path.dirname(v.root), "Work-aside"), path.join(sourcesDir, "Work"));
    rt = start();
    expect((await get(rt, "/state")).body).toEqual({ homePath: "vault/Notes/A.md", favourites: ["vault/Home.md"] });

    fs.rmSync(path.join(sourcesDir, "Work"), { recursive: true });
    rt = start();
    expect((await get(rt, "/state")).body).toEqual({ homePath: "Notes/A.md", favourites: ["Home.md"] });
    expect(fingerprint(STATE2)).toEqual(file);
  });

  it("removing a source hides its favourites (kept, and logged at startup); adding it again brings them back", async () => {
    let rt = start();
    await post(rt, "/favourites/toggle", { path: "Work/W.md" });
    await post(rt, "/favourites/toggle", { path: "vault/Home.md" });
    await post(rt, "/home", { path: "Work/W.md" });

    await rt.save((f) => ({ ...f, sources: [{ id: "vault", type: "folder", vault: true }] }));
    expect((await get(rt, "/state")).body).toEqual({ homePath: null, favourites: ["Home.md"] });
    // A change while it's away keeps the hidden entries.
    await post(rt, "/favourites/toggle", { path: "Notes/A.md" });
    expect(stored(STATE2)).toEqual({ homePath: "Work/W.md", favourites: ["Work/W.md", "vault/Home.md", "vault/Notes/A.md"] });
    out = [];
    rt = start();
    expect(out).toContain('viewer state: home or favourites in sources not served now are kept and hidden: "Work"');

    await rt.save((f) => ({ ...f, sources: [{ id: "vault", type: "folder", vault: true }, { id: "Work", type: "folder", folder: "Work" }] }));
    expect((await get(rt, "/state")).body).toEqual({ homePath: "Work/W.md", favourites: ["Work/W.md", "vault/Home.md", "vault/Notes/A.md"] });
  });

  it("renaming or reordering sources touches no state", async () => {
    const rt = start();
    await post(rt, "/favourites/toggle", { path: "Work/W.md" });
    const file = fingerprint(STATE2);
    await rt.save((f) => ({ ...f, sources: [{ id: "Work", name: "Job", type: "folder", folder: "Work" }, { id: "vault", name: "Notes", type: "folder", vault: true }] }));
    expect((await get(rt, "/state")).body.favourites).toEqual(["Work/W.md"]);
    expect(fingerprint(STATE2)).toEqual(file);
  });
});

describe("readStoredState and seedStoredState directly", () => {
  const layout = { primary: "vault", names: { Work: "Work" } };

  it("reads state.json through the legacy rule while there's no state2.json, without writing", () => {
    v.put(STATE, LEGACY);
    expect(readStoredState(v.root, layout).homePath).toBe("Work/W.md");
    expect(fs.existsSync(path.join(v.root, STATE2))).toBe(false);
  });

  it("seedStoredState says nothing when there's nothing to do", () => {
    expect(seedStoredState(v.root, layout)).toBeNull();
    v.put(STATE2, JSON.stringify({ homePath: null, favourites: [] }));
    v.put(STATE, LEGACY);
    expect(seedStoredState(v.root, layout)).toBeNull();
  });
});

describe("the old state folder synced back", () => {
  it("never wins over a .mdvju/ that has state2.json, whatever state.json's age", () => {
    v.put(STATE2, JSON.stringify({ homePath: "vault/Home.md", favourites: [] }));
    v.put(STATE, LEGACY);
    v.put(".obsidian-mobile-viewer/state.json", JSON.stringify({ homePath: "Old.md", favourites: [] }));
    const past = new Date(Date.UTC(2026, 0, 1));
    fs.utimesSync(path.join(v.root, STATE), past, past);
    const line = migrateViewerStateDir(v.root, 1234);
    expect(line).toContain("kept .mdvju/");
    expect(stored(STATE2)).toEqual({ homePath: "vault/Home.md", favourites: [] });
    expect(fs.existsSync(path.join(v.root, ".obsidian-mobile-viewer.bak"))).toBe(true);
  });
});
