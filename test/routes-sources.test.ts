// Two sources (src/sources.ts): the vault ("vault", primary) and a folder
// source "Work". The top level is the list of sources, every path starts
// with its source's id, and the vault's own folder "Work/" is simply
// "vault/Work/": nothing is hidden. Every route over both, GET /sources,
// and how links are scoped and resolved.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as path from "path";
import { api, makeApp, makeSource, makeVault, vaultSource, type TestVault } from "./support";
import { folderSource, type Source } from "../src/sources";

const TOKEN = "test-token-123";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let v: TestVault;
let vault: Source;
let work: Source;
let http: ReturnType<typeof api>;
let app: ReturnType<typeof makeApp>;
let logs: string[];

const appWith = (sources: Source[], ttl = 0) => makeApp(v, { authToken: TOKEN, sources, indexTtlMs: ttl, log: (l) => logs.push(l) });

beforeEach(() => {
  logs = [];
  v = makeVault({
    "Home.md": "# Home\n",
    "Notes/Default.md": "# Default\n",
    // The vault's own folder named like the source: reachable as vault/Work.
    "Work/Own.md": "# the vault's own Work folder\n",
  });
  vault = vaultSource(v);
  work = makeSource(v, "Work", {
    "A.md": "# A\n\n- [ ] task\n",
    "Sub/B.md": "# B\n",
    "pic.png": PNG_BYTES,
    "doc.pdf": "%PDF-1.4",
  });
  app = appWith([vault, work]);
  http = api(app, TOKEN);
});

afterEach(() => v.cleanup());

describe("GET /tree with two sources", () => {
  it("lists only the sources at the top, in the configured order", async () => {
    expect((await http.get("/tree")).body).toEqual({ folders: ["vault", "Work"], files: [], pdfs: [] });
    expect((await http.get("/tree", { path: "/" })).body).toEqual({ folders: ["vault", "Work"], files: [], pdfs: [] });
    const reordered = api(appWith([work, vault]), TOKEN);
    expect((await reordered.get("/tree")).body.folders).toEqual(["Work", "vault"]);
  });

  it("lists inside each source with prefixed paths; the vault's own Work/ is vault/Work", async () => {
    expect((await http.get("/tree", { path: "vault" })).body).toEqual({ folders: ["vault/Notes", "vault/Work"], files: ["vault/Home.md"], pdfs: [] });
    expect((await http.get("/tree", { path: "vault/Work" })).body).toEqual({ folders: [], files: ["vault/Work/Own.md"], pdfs: [] });
    expect((await http.get("/tree", { path: "Work" })).body).toEqual({ folders: ["Work/Sub"], files: ["Work/A.md"], pdfs: ["Work/doc.pdf"] });
    expect((await http.get("/tree", { path: "Work/Sub" })).body).toEqual({ folders: [], files: ["Work/Sub/B.md"], pdfs: [] });
  });

  it("refuses an unprefixed path (no fallback to the vault) and a dot segment", async () => {
    expect((await http.get("/tree", { path: "Notes" })).status).toBe(400);
    expect((await http.get("/tree", { path: "Work/.." })).status).toBe(400);
  });
});

describe("reading and writing inside a source", () => {
  it("GET /file and /file/download read each source's note", async () => {
    expect((await http.get("/file", { path: "Work/A.md" })).text).toBe("# A\n\n- [ ] task\n");
    expect((await http.get("/file", { path: "vault/Work/Own.md" })).text).toBe("# the vault's own Work folder\n");
    expect((await http.get("/file", { path: "vault/Home.md" })).text).toBe("# Home\n");
    const dl = await http.get("/file/download", { path: "Work/Sub/B.md" });
    expect(dl.status).toBe(200);
    expect(dl.text).toBe("# B\n");
  });

  it("GET /file of an unprefixed path is a 400, as the shipped app's last note gets once", async () => {
    const old = await http.get("/file", { path: "Home.md" });
    expect(old.status).toBe(400);
    expect(old.body.error).toContain("source's id");
    expect((await http.get("/file", { path: "Work/Own.md" })).status).toBe(404);
  });

  it("GET /attachment serves a source's file, and a byte range of it", async () => {
    const whole = await http.get("/attachment", { path: "Work/pic.png" }).buffer(true);
    expect(whole.status).toBe(200);
    expect(Buffer.compare(whole.body as Buffer, PNG_BYTES)).toBe(0);
    const part = await http.get("/attachment", { path: "Work/pic.png" }).set("Range", "bytes=1-3").buffer(true);
    expect(part.status).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 1-3/${PNG_BYTES.length}`);
    expect(Buffer.compare(part.body as Buffer, PNG_BYTES.subarray(1, 4))).toBe(0);
  });

  it("POST /file/checkbox ticks a task in the source's own file", async () => {
    const res = await http.post("/file/checkbox", { path: "Work/A.md", line: 3, checked: true, expectedLine: "- [ ] task" });
    expect(res.status).toBe(200);
    expect(v.read("A.md", work.root)).toBe("# A\n\n- [x] task\n");
  });

  it("POST /file/checkbox in a read-only source is a 403, and the file is untouched", async () => {
    const readOnly: Source = { ...work, readOnly: true };
    const ro = api(appWith([vault, readOnly]), TOKEN);
    const res = await ro.post("/file/checkbox", { path: "Work/A.md", line: 3, checked: true, expectedLine: "- [ ] task" });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("read-only");
    expect(v.read("A.md", work.root)).toBe("# A\n\n- [ ] task\n");
  });
});

describe("GET /search, /paths and /recent over every source", () => {
  it("/search finds notes in both, each with its prefix", async () => {
    const res = await http.get("/search", { q: ".md" });
    expect(res.body.results).toEqual(expect.arrayContaining(["Work/A.md", "vault/Home.md", "vault/Work/Own.md"]));
    expect((await http.get("/search", { q: "own" })).body.results).toEqual(["vault/Work/Own.md"]);
  });

  it("/paths lists both, with each source's id as a folder", async () => {
    expect((await http.get("/paths")).body).toEqual({
      folders: ["vault", "vault/Notes", "vault/Work", "Work", "Work/Sub"],
      files: ["vault/Home.md", "vault/Notes/Default.md", "vault/Work/Own.md", "Work/A.md", "Work/Sub/B.md"],
      pdfs: ["Work/doc.pdf"],
    });
  });

  it("/recent pages over both, with a cursor carrying a source's path", async () => {
    const at = (full: string, s: number) => fs.utimesSync(full, s, s);
    at(path.join(v.root, "Home.md"), 1000);
    at(path.join(v.root, "Work/Own.md"), 500);
    at(path.join(v.root, "Notes/Default.md"), 3000);
    at(path.join(work.root, "A.md"), 2000);
    at(path.join(work.root, "Sub/B.md"), 2000);
    const all = (await http.get("/recent")).body.results.map((r: { path: string }) => r.path);
    expect(all).toEqual(["vault/Notes/Default.md", "Work/A.md", "Work/Sub/B.md", "vault/Home.md", "vault/Work/Own.md"]);
    const next = (await http.get("/recent", { cursor: "2000000|Work/A.md" })).body.results.map((r: { path: string }) => r.path);
    expect(next).toEqual(["Work/Sub/B.md", "vault/Home.md", "vault/Work/Own.md"]);
  });
});

describe("GET /sources", () => {
  it("lists every source in order, with its id, name, type, location, note count and last change", async () => {
    fs.utimesSync(path.join(work.root, "A.md"), 2000, 2000);
    fs.utimesSync(path.join(work.root, "Sub/B.md"), 3000, 3000);
    const named = folderSource("Work", work.root, { name: "Work notes", folder: "Work" });
    const res = await api(appWith([vault, named]), TOKEN).get("/sources");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      prefixed: true,
      primary: "vault",
      sources: [
        { id: "vault", name: "vault", type: "folder", typeLabel: "Folder", readOnly: false, location: "Main vault folder", noteCount: 3, lastChangeMs: expect.any(Number) },
        { id: "Work", name: "Work notes", type: "folder", typeLabel: "Folder", readOnly: false, location: "Folder “Work” in the sources folder", noteCount: 2, lastChangeMs: 3_000_000 },
      ],
    });
  });

  it("with one source: not prefixed, the one source; an empty source has no last change", async () => {
    const empty = makeVault();
    try {
      const res = await api(makeApp(empty, { authToken: TOKEN }), TOKEN).get("/sources");
      expect(res.body).toEqual({
        prefixed: false,
        primary: "vault",
        sources: [{ id: "vault", name: "vault", type: "folder", typeLabel: "Folder", readOnly: false, location: "Main vault folder", noteCount: 0, lastChangeMs: null }],
      });
    } finally {
      empty.cleanup();
    }
  });

  it("needs the Bearer token like the rest", async () => {
    expect((await request(app).get("/sources")).status).toBe(401);
  });
});

describe("home and favourites", () => {
  const stored = () => JSON.parse(v.read(".mdvju/state2.json"));

  it("are stored canonically in the primary's state2.json, and answered with API paths", async () => {
    expect((await http.post("/home", { path: "Work/A.md" })).body.homePath).toBe("Work/A.md");
    expect((await http.post("/favourites/toggle", { path: "vault/Notes/Default.md" })).body.favourites).toEqual(["vault/Notes/Default.md"]);
    expect(stored()).toEqual({ homePath: "Work/A.md", favourites: ["vault/Notes/Default.md"] });
    expect((await http.get("/state")).body).toEqual({ homePath: "Work/A.md", favourites: ["vault/Notes/Default.md"] });
    expect(fs.existsSync(path.join(v.root, ".mdvju/state.json"))).toBe(false);
    expect(fs.existsSync(path.join(work.root, ".mdvju"))).toBe(false);
  });

  it("refuse a path that climbs out of a source, or names none", async () => {
    expect((await http.post("/home", { path: "Work/../Home.md" })).status).toBe(400);
    expect((await http.post("/home", { path: "Home.md" })).status).toBe(400);
  });
});

describe("a symlink in the vault into a source's folder", () => {
  it("is refused: it leads out of the vault's root", async () => {
    fs.symlinkSync(work.root, path.join(v.root, "ToWork"), "dir");
    expect((await http.get("/file", { path: "vault/ToWork/A.md" })).status).toBe(400);
    expect((await http.get("/tree", { path: "vault" })).body.folders).toEqual(["vault/Notes", "vault/Work"]);
  });
});

describe("GET /health", () => {
  it("is 200 while every source has entries", async () => {
    expect((await request(app).get("/health")).status).toBe(200);
  });

  it("is 200 for a source that was empty from the start (a new folder, not a stale mount)", async () => {
    const empty = makeSource(v, "Empty");
    expect((await request(appWith([vault, work, empty])).get("/health")).status).toBe(200);
  });

  it("is 503 when a source that had entries at startup empties later", async () => {
    for (const name of fs.readdirSync(work.root)) fs.rmSync(path.join(work.root, name), { recursive: true });
    expect((await request(app).get("/health")).status).toBe(503);
  });

  it("is 503 when one source is gone, also one that started empty", async () => {
    const empty = makeSource(v, "Empty");
    const withEmpty = appWith([vault, work, empty]);
    fs.rmSync(empty.root, { recursive: true });
    expect((await request(withEmpty).get("/health")).status).toBe(503);
    fs.rmSync(work.root, { recursive: true });
    expect((await request(app).get("/health")).status).toBe(503);
  });

  it("is 503 for an empty vault, as before there were sources", async () => {
    for (const name of fs.readdirSync(v.root)) fs.rmSync(path.join(v.root, name), { recursive: true });
    expect((await request(appWith([vault, work])).get("/health")).status).toBe(503);
  });
});

// A link in a note (`note`, or a Markdown image's `from`) is resolved in
// that note's source only. A link that names its source (`source`) in that
// source. Any other link: the primary first, then the others in order.
describe("links", () => {
  // A PNG's signature and IHDR: all imageSize reads.
  const pngHeader = (width: number, height: number) => {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "latin1");
    ihdr.writeUInt32BE(width, 8);
    ihdr.writeUInt32BE(height, 12);
    return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), ihdr]);
  };
  const resolve = async (query: Record<string, string>) => (await http.get("/resolve", query)).body;
  const resolved = async (link: string, note?: string) => (await resolve(note === undefined ? { link } : { link, note })).path;
  const embed = async (query: Record<string, string>) => (await http.get("/resolve-embed", query)).body;

  beforeEach(() => {
    for (const dir of [v.root, work.root]) {
      v.put("Index.md", "# Index\n", dir);
      v.put("Sub/Index.md", "# Sub index\n", dir);
    }
    v.put("pic.png", pngHeader(10, 20));
    v.put("pic.png", pngHeader(30, 40), work.root);
    v.put("x.png", PNG_BYTES);
    v.put("OnlyDefault.md", "# only in the vault\n");
    v.put("OnlyWork.md", "# only in Work\n", work.root);
    v.put("Default alias.md", "---\naliases: [Shared]\n---\n# d\n");
    v.put("Work alias.md", "---\naliases: [Shared]\n---\n# w\n", work.root);
  });

  describe("scoped to the note's source", () => {
    it("[[Index]] from a note in Work is Work's Index, from the vault the vault's", async () => {
      expect(await resolved("Index", "Work/A.md")).toBe("Work/Index.md");
      expect(await resolved("Index", "vault/Home.md")).toBe("vault/Index.md");
    });

    it("a name only in the other source is null, not a fall-through", async () => {
      expect(await resolved("OnlyWork", "vault/Home.md")).toBeNull();
      expect(await resolved("OnlyDefault", "Work/A.md")).toBeNull();
    });

    it("a path link and an alias stay in the source", async () => {
      expect(await resolved("Sub/Index", "Work/Sub/B.md")).toBe("Work/Sub/Index.md");
      expect(await resolved("Sub/Index", "vault/Notes/Default.md")).toBe("vault/Sub/Index.md");
      expect(await resolved("Shared", "Work/A.md")).toBe("Work/Work alias.md");
      expect(await resolved("Shared", "vault/Home.md")).toBe("vault/Default alias.md");
    });

    it("an ![[embed]] stays in the source, with the image's size", async () => {
      expect(await embed({ link: "pic.png", note: "Work/A.md" })).toMatchObject({ path: "Work/pic.png", width: 30, height: 40 });
      expect(await embed({ link: "pic.png", note: "vault/Home.md" })).toMatchObject({ path: "vault/pic.png", width: 10, height: 20 });
      expect((await embed({ link: "x.png", note: "Work/A.md" })).path).toBeNull();
    });

    it("a Markdown image's / is its source's root, and .. can't climb out of it", async () => {
      expect((await embed({ link: "/pic.png", from: "Work/A.md" })).path).toBe("Work/pic.png");
      expect((await embed({ link: "../pic.png", from: "Work/Sub/B.md" })).path).toBe("Work/pic.png");
      expect((await embed({ link: "../../x.png", from: "Work/A.md" })).path).toBeNull();
      expect((await embed({ link: "/Work/pic.png", from: "vault/Home.md" })).path).toBeNull();
    });

    it("a note added to Work after the index was built resolves (the fresh retry runs on Work's index)", async () => {
      const TTL_MS = 50;
      const stale = api(appWith([vault, work], TTL_MS), TOKEN);
      expect((await stale.get("/resolve", { link: "Index", note: "Work/A.md" })).body.path).toBe("Work/Index.md"); // the snapshot
      await new Promise((r) => setTimeout(r, TTL_MS * 3));
      v.put("New.md", "# new\n", work.root);
      expect((await stale.get("/resolve", { link: "New", note: "Work/A.md" })).body.path).toBe("Work/New.md");
    });
  });

  describe("source=<id>: a link that names its source", () => {
    it("resolves only in that source", async () => {
      expect(await resolve({ link: "Index", source: "Work" })).toEqual({ path: "Work/Index.md" });
      expect(await resolve({ link: "Index", source: "vault" })).toEqual({ path: "vault/Index.md" });
      expect(await resolve({ link: "OnlyDefault", source: "Work" })).toEqual({ path: null });
      expect((await embed({ link: "pic.png", source: "Work" })).path).toBe("Work/pic.png");
    });

    it("an unknown id is a hint: resolved unscoped, with sourceMatched: false", async () => {
      expect(await resolve({ link: "OnlyWork", source: "Obsidian Vault" })).toEqual({ path: "Work/OnlyWork.md", sourceMatched: false });
      expect(await resolve({ link: "Missing", source: "Obsidian Vault" })).toEqual({ path: null, sourceMatched: false });
      expect(await embed({ link: "nothing.png", source: "Nope" })).toEqual({ path: null, sourceMatched: false });
    });

    it("an empty source is a 400, like any empty parameter", async () => {
      expect((await http.get("/resolve", { link: "Index", source: "" })).status).toBe(400);
    });
  });

  describe("unscoped: the primary first, then the others in order", () => {
    it("a name in both resolves in the primary, wherever it is in the order", async () => {
      expect(await resolved("Index")).toBe("vault/Index.md");
      const reordered = api(appWith([work, vault]), TOKEN);
      expect((await reordered.get("/resolve", { link: "Index" })).body.path).toBe("vault/Index.md");
    });

    it("a name only in another source is found there", async () => {
      expect(await resolved("OnlyWork")).toBe("Work/OnlyWork.md");
      expect(await resolved("OnlyDefault")).toBe("vault/OnlyDefault.md");
    });

    it("a vault path link made before sources (an agent's _Projects/... link) opens the vault's note, not a same-named one elsewhere", async () => {
      v.put("_Projects/Plan.md", "# vault plan\n");
      v.put("Plan.md", "# work plan, shorter path\n", work.root);
      expect(await resolved("_Projects/Plan")).toBe("vault/_Projects/Plan.md");
    });

    it("an exact name in a later source beats a basename-only match in the primary", async () => {
      v.put("Deep/Topic.md", "# vault topic\n");
      v.put("Projects/Topic.md", "# work topic\n", work.root);
      expect(await resolved("Projects/Topic")).toBe("Work/Projects/Topic.md");
    });

    it("an alias-only match is taken only when nothing names the link exactly", async () => {
      expect(await resolved("Shared")).toBe("vault/Default alias.md");
    });

    it("a note the path rules refuse is ignored: unscoped", async () => {
      expect(await resolved("OnlyWork", "../A.md")).toBe("Work/OnlyWork.md");
    });
  });

  // A link whose first segment is a source id: made before sources (the
  // vault's own folder of that name), or in 1.2 (when it was a source).
  describe("unscoped Work/Plan, Work being a source id and a vault folder", () => {
    it("only the vault's Work/Plan.md exists: the vault's", async () => {
      v.put("Work/Plan.md", "# vault\n");
      expect(await resolved("Work/Plan")).toBe("vault/Work/Plan.md");
    });

    it("only source Work's Plan.md exists: the source's", async () => {
      v.put("Plan.md", "# work\n", work.root);
      expect(await resolved("Work/Plan")).toBe("Work/Plan.md");
    });

    it("both exist: the primary's, and the ambiguity is logged", async () => {
      v.put("Work/Plan.md", "# vault\n");
      v.put("Plan.md", "# work\n", work.root);
      expect(await resolved("Work/Plan")).toBe("vault/Work/Plan.md");
      expect(logs.some((l) => l.includes('"Work/Plan"') && l.includes("vault") && l.includes("Work"))).toBe(true);
    });

    it("neither: the ordered basename search, the primary first", async () => {
      v.put("Elsewhere/Plan.md", "# vault\n");
      v.put("Deeper/Plan.md", "# work\n", work.root);
      expect(await resolved("Work/Plan")).toBe("vault/Elsewhere/Plan.md");
      expect(logs).toEqual([]);
    });

    it("keeps a heading and an alias part", async () => {
      v.put("Plan.md", "# work\n", work.root);
      expect(await resolved("Work/Plan#Heading|shown")).toBe("Work/Plan.md");
    });
  });
});
