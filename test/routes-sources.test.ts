// Note sources beside the vault (src/sources.ts): a default vault plus a
// source "Work", shown as a top-level folder. Every route over both, and
// shadowing: the vault's own top-level "Work/" is hidden behind the source.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as path from "path";
import { api, makeApp, makeSource, makeVault, type TestVault } from "./support";
import type { Source } from "../src/sources";

const TOKEN = "test-token-123";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let v: TestVault;
let work: Source;
let http: ReturnType<typeof api>;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  v = makeVault({
    "Home.md": "# Home\n",
    "Notes/Default.md": "# Default\n",
    // Shadowed by the source "Work": never listed, found or opened.
    "Work/Hidden.md": "# Hidden\n",
  });
  work = makeSource(v, "Work", {
    "A.md": "# A\n\n- [ ] task\n",
    "Sub/B.md": "# B\n",
    "pic.png": PNG_BYTES,
    "doc.pdf": "%PDF-1.4",
  });
  app = makeApp(v, { authToken: TOKEN, extraSources: [work], indexTtlMs: 0 });
  http = api(app, TOKEN);
});

afterEach(() => v.cleanup());

describe("GET /tree with a source", () => {
  it("lists the source as a folder at the root, and hides the vault's own Work/", async () => {
    const res = await http.get("/tree");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ folders: ["Notes", "Work"], files: ["Home.md"], pdfs: [] });
  });

  it("lists inside the source with API paths", async () => {
    expect((await http.get("/tree", { path: "Work" })).body).toEqual({ folders: ["Work/Sub"], files: ["Work/A.md"], pdfs: ["Work/doc.pdf"] });
    expect((await http.get("/tree", { path: "Work/Sub" })).body).toEqual({ folders: [], files: ["Work/Sub/B.md"], pdfs: [] });
  });

  it("refuses a dot segment that would climb out of the source", async () => {
    expect((await http.get("/tree", { path: "Work/.." })).status).toBe(400);
  });
});

describe("reading and writing inside a source", () => {
  it("GET /file and /file/download read a source's note", async () => {
    expect((await http.get("/file", { path: "Work/A.md" })).text).toBe("# A\n\n- [ ] task\n");
    const dl = await http.get("/file/download", { path: "Work/Sub/B.md" });
    expect(dl.status).toBe(200);
    expect(dl.text).toBe("# B\n");
  });

  it("GET /file never reaches the vault's shadowed Work/", async () => {
    expect((await http.get("/file", { path: "Work/Hidden.md" })).status).toBe(404);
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
});

describe("GET /search, /paths and /recent over every source", () => {
  it("/search finds notes in both, never the shadowed one", async () => {
    v.put("Work.md", "# a note named like the source, not shadowed\n");
    const res = await http.get("/search", { q: ".md" });
    expect(res.body.results).toEqual(expect.arrayContaining(["Work/A.md", "Home.md", "Work.md"]));
    expect((await http.get("/search", { q: "hidden" })).body.results).toEqual([]);
  });

  it("/paths lists both, with the source's own folder", async () => {
    expect((await http.get("/paths")).body).toEqual({
      folders: ["Notes", "Work", "Work/Sub"],
      files: ["Home.md", "Notes/Default.md", "Work/A.md", "Work/Sub/B.md"],
      pdfs: ["Work/doc.pdf"],
    });
  });

  it("/recent pages over both, with a cursor carrying a source's path", async () => {
    const at = (full: string, s: number) => fs.utimesSync(full, s, s);
    at(path.join(v.root, "Home.md"), 1000);
    at(path.join(v.root, "Notes/Default.md"), 3000);
    at(path.join(work.root, "A.md"), 2000);
    at(path.join(work.root, "Sub/B.md"), 2000);
    const all = (await http.get("/recent")).body.results.map((r: { path: string }) => r.path);
    expect(all).toEqual(["Notes/Default.md", "Work/A.md", "Work/Sub/B.md", "Home.md"]);
    const next = (await http.get("/recent", { cursor: "2000000|Work/A.md" })).body.results.map((r: { path: string }) => r.path);
    expect(next).toEqual(["Work/Sub/B.md", "Home.md"]);
  });
});

describe("home and favourites", () => {
  const state = () => JSON.parse(v.read(".mdvju/state.json"));

  it("keep a source's path in the default vault's state file", async () => {
    expect((await http.post("/home", { path: "Work/A.md" })).body.homePath).toBe("Work/A.md");
    expect((await http.post("/favourites/toggle", { path: "Work/Sub/B.md" })).body.favourites).toEqual(["Work/Sub/B.md"]);
    expect(state()).toMatchObject({ homePath: "Work/A.md", favourites: ["Work/Sub/B.md"] });
    expect((await http.get("/state")).body).toEqual({ homePath: "Work/A.md", favourites: ["Work/Sub/B.md"] });
    expect(fs.existsSync(path.join(work.root, ".mdvju"))).toBe(false);
  });

  it("refuse a path that climbs out of a source", async () => {
    expect((await http.post("/home", { path: "Work/../Home.md" })).status).toBe(400);
  });
});

describe("a symlink in the vault into a source's folder", () => {
  it("is refused: it leads out of the vault's root", async () => {
    fs.symlinkSync(work.root, path.join(v.root, "ToWork"), "dir");
    expect((await http.get("/file", { path: "ToWork/A.md" })).status).toBe(400);
    expect((await http.get("/tree")).body.folders).toEqual(["Notes", "Work"]);
  });
});

describe("GET /health", () => {
  it("is 200 while every source has entries", async () => {
    expect((await request(app).get("/health")).status).toBe(200);
  });

  it("is 200 for a source that was empty from the start (a new folder, not a stale mount)", async () => {
    const empty = makeSource(v, "Empty");
    expect((await request(makeApp(v, { extraSources: [work, empty] })).get("/health")).status).toBe(200);
  });

  it("is 503 when a source that had entries at startup empties later", async () => {
    for (const name of fs.readdirSync(work.root)) fs.rmSync(path.join(work.root, name), { recursive: true });
    expect((await request(app).get("/health")).status).toBe(503);
  });

  it("is 503 when one source is gone, also one that started empty", async () => {
    const empty = makeSource(v, "Empty");
    const withEmpty = makeApp(v, { extraSources: [work, empty] });
    fs.rmSync(empty.root, { recursive: true });
    expect((await request(withEmpty).get("/health")).status).toBe(503);
    fs.rmSync(work.root, { recursive: true });
    expect((await request(app).get("/health")).status).toBe(503);
  });

  it("is 503 for an empty vault, as before there were sources", async () => {
    for (const name of fs.readdirSync(v.root)) fs.rmSync(path.join(v.root, name), { recursive: true });
    expect((await request(makeApp(v, { extraSources: [work] })).get("/health")).status).toBe(503);
  });
});

// A link is resolved in the source of the note it's in (`note`, or a
// Markdown image's `from`), never in another one. Without a note, over
// every source, as before there were sources.
describe("links stay within their source", () => {
  // A PNG's signature and IHDR: all imageSize reads.
  const pngHeader = (width: number, height: number) => {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "latin1");
    ihdr.writeUInt32BE(width, 8);
    ihdr.writeUInt32BE(height, 12);
    return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), ihdr]);
  };
  const resolve = async (link: string, note?: string) => (await http.get("/resolve", note === undefined ? { link } : { link, note })).body.path;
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

  it("[[Index]] from a note in Work is Work's Index, from the vault the vault's", async () => {
    expect(await resolve("Index", "Work/A.md")).toBe("Work/Index.md");
    expect(await resolve("Index", "Home.md")).toBe("Index.md");
    expect(await resolve("Index")).toBe("Index.md"); // no note: every source, as before
  });

  it("a name only in the other source is null, not a fall-through", async () => {
    expect(await resolve("OnlyWork", "Home.md")).toBeNull();
    expect(await resolve("OnlyDefault", "Work/A.md")).toBeNull();
    expect(await resolve("OnlyWork")).toBe("Work/OnlyWork.md");
  });

  it("a path link and an alias stay in the source", async () => {
    expect(await resolve("Sub/Index", "Work/Sub/B.md")).toBe("Work/Sub/Index.md");
    expect(await resolve("Sub/Index", "Notes/Default.md")).toBe("Sub/Index.md");
    expect(await resolve("Shared", "Work/A.md")).toBe("Work/Work alias.md");
    expect(await resolve("Shared", "Home.md")).toBe("Default alias.md");
  });

  it("a link from the vault never finds its shadowed Work/ folder", async () => {
    expect(await resolve("Hidden", "Home.md")).toBeNull();
    expect(await resolve("Hidden")).toBeNull();
  });

  it("an ![[embed]] stays in the source, with the image's size", async () => {
    expect(await embed({ link: "pic.png", note: "Work/A.md" })).toMatchObject({ path: "Work/pic.png", width: 30, height: 40 });
    expect(await embed({ link: "pic.png", note: "Home.md" })).toMatchObject({ path: "pic.png", width: 10, height: 20 });
    expect((await embed({ link: "x.png", note: "Work/A.md" })).path).toBeNull();
  });

  it("a Markdown image's / is its source's root, and .. can't climb out of it", async () => {
    expect((await embed({ link: "/pic.png", from: "Work/A.md" })).path).toBe("Work/pic.png");
    expect((await embed({ link: "../pic.png", from: "Work/Sub/B.md" })).path).toBe("Work/pic.png");
    expect((await embed({ link: "../../x.png", from: "Work/A.md" })).path).toBeNull();
    expect((await embed({ link: "/Work/pic.png", from: "Home.md" })).path).toBeNull();
  });

  it("a note added to Work after the index was built resolves (the fresh retry runs on Work's index)", async () => {
    const TTL_MS = 50;
    const stale = api(makeApp(v, { authToken: TOKEN, extraSources: [work], indexTtlMs: TTL_MS }), TOKEN);
    expect((await stale.get("/resolve", { link: "Index", note: "Work/A.md" })).body.path).toBe("Work/Index.md"); // the snapshot
    await new Promise((r) => setTimeout(r, TTL_MS * 3));
    v.put("New.md", "# new\n", work.root);
    expect((await stale.get("/resolve", { link: "New", note: "Work/A.md" })).body.path).toBe("Work/New.md");
  });

  it("a note the path rules refuse is ignored: every source, as without one", async () => {
    expect(await resolve("OnlyWork", "../A.md")).toBe("Work/OnlyWork.md");
  });
});
