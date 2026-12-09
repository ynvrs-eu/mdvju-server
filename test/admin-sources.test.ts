// The admin Sources page (src/admin/sources-page.ts): the saved source
// list, add/remove/rename applied live, and home and favourites moved on
// a rename.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as path from "path";
import { moveStatePrefix, unservedStateFolders } from "../src/viewer-state";
import { makeVault, type TestVault } from "./support";
import { get, makeAdmin, post, setUp, signIn, type AdminHarness } from "./admin-support";

const TOKEN = "sources-test-token";
let v: TestVault;
let h: AdminHarness;
let cookie: string;
let csrf: string;

/** Makes `<sources>/<folder>` with `files`. */
function folder(name: string, files: Record<string, string> = {}): string {
  const dir = path.join(path.dirname(v.root), "sources", name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) v.put(rel, content, dir);
  return dir;
}

async function start() {
  h = makeAdmin(v, { AUTH_TOKEN: TOKEN });
  await setUp(h);
  ({ cookie, csrf } = await signIn(h));
}

const api = (url: string, query: Record<string, string> = {}) => request(h.app).get(url).query(query).set("Authorization", `Bearer ${TOKEN}`);
const apiPost = (url: string, body: object) => request(h.app).post(url).send(body).set("Authorization", `Bearer ${TOKEN}`);
const settings = () => {
  const file = path.join(v.secrets, "settings.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : null;
};
const form = (url: string, body: Record<string, string>) => post(h, url, { _csrf: csrf, ...body }, cookie);

beforeEach(() => {
  v = makeVault({ "Home.md": "# Home\n" });
});

afterEach(() => v.cleanup());

describe("with no saved list", () => {
  it("behaves as v1.2.0: every subfolder is a source named after itself, and viewing the page saves nothing", async () => {
    folder("Work", { "A.md": "# A\n" });
    folder("Archive", { "Old.md": "# Old\n" });
    await start();
    expect((await api("/tree")).body.folders).toEqual(["Archive", "Work"]);
    const page = await get(h, "/admin/sources", cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("No list saved yet");
    expect(page.text).toContain("<td>Work</td>");
    expect(settings()).toBeNull();
  });

  it("a folder mounted after startup can be added; the first change saves the whole list", async () => {
    folder("Work", { "A.md": "# A\n" });
    await start();
    folder("Later", { "L.md": "# L\n" });
    expect((await get(h, "/admin/sources", cookie)).text).toContain("<option>Later</option>");
    expect((await form("/admin/sources/add", { folder: "Later", name: "" })).status).toBe(303);
    expect(settings().sources).toEqual([
      { type: "folder", name: "Work", folder: "Work" },
      { type: "folder", name: "Later", folder: "Later" },
    ]);
    expect((await api("/tree")).body.folders).toEqual(["Later", "Work"]);
  });

  it("refuses the first save when a served source is a link out of SOURCES_DIR, which a saved list can't hold", async () => {
    folder("Work");
    fs.symlinkSync(v.outside, path.join(path.dirname(v.root), "sources", "Linked"), "dir");
    await start();
    expect((await api("/tree")).body.folders).toEqual(["Linked", "Work"]);
    const res = await form("/admin/sources/remove", { name: "Work" });
    expect(res.status).toBe(400);
    expect(res.text).toContain("can&#39;t be kept in a saved list");
    expect(settings()).toBeNull();
    // That source itself can be removed, which saves the rest.
    expect((await form("/admin/sources/remove", { name: "Linked" })).status).toBe(303);
    expect(settings().sources).toEqual([{ type: "folder", name: "Work", folder: "Work" }]);
  });
});

describe("changes apply without a restart", () => {
  beforeEach(async () => {
    folder("work-notes", { "A.md": "# A\n\n- [ ] task\n", "Sub/B.md": "# B\n" });
    folder("other", { "O.md": "# O\n" });
    // Saved list with one of the two.
    fs.writeFileSync(path.join(v.secrets, "settings.json"), JSON.stringify({ version: 1, settings: {}, sources: [{ type: "folder", name: "Work", folder: "work-notes" }] }));
    await start();
  });

  it("add: the new source is in /tree and /search at once", async () => {
    expect((await api("/tree")).body.folders).toEqual(["Work"]);
    const res = await form("/admin/sources/add", { folder: "other", name: "Other" });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/admin/sources?done=added");
    expect((await api("/tree")).body.folders).toEqual(["Other", "Work"]);
    expect((await api("/search", { q: "O.md" })).body.results).toContain("Other/O.md");
    expect(h.logs.join("\n")).toMatch(/admin: source "Other" added \(folder other\)/);
  });

  it("remove: gone from /tree and /search, the folder untouched and offered again", async () => {
    expect((await get(h, "/admin/sources/remove?name=Work", cookie)).text).toContain("The app stops showing <strong>Work</strong>.");
    expect((await form("/admin/sources/remove", { name: "Work" })).status).toBe(303);
    expect((await api("/tree")).body.folders).toEqual([]);
    expect((await api("/search", { q: "A.md" })).body.results).toEqual([]);
    expect(fs.existsSync(path.join(path.dirname(v.root), "sources", "work-notes", "A.md"))).toBe(true);
    expect((await get(h, "/admin/sources", cookie)).text).toContain("<option>work-notes</option>");
  });

  it("rename: /tree and /search use the new name, and home and favourites move along", async () => {
    await apiPost("/home", { path: "Work/A.md" });
    await apiPost("/favourites/toggle", { path: "Work/Sub/B.md" });
    await apiPost("/favourites/toggle", { path: "Home.md" });
    const res = await form("/admin/sources/rename", { name: "Work", newName: "Job" });
    expect(res.status).toBe(303);
    expect((await api("/tree")).body.folders).toEqual(["Job"]);
    expect((await api("/search", { q: "B.md" })).body.results).toEqual(["Job/Sub/B.md"]);
    expect((await api("/state")).body).toEqual({ homePath: "Job/A.md", favourites: ["Job/Sub/B.md", "Home.md"] });
    expect(settings().sources).toEqual([{ type: "folder", name: "Job", folder: "work-notes" }]);
    expect(h.logs.join("\n")).toMatch(/admin: source "Work" renamed to "Job"/);
  });

  // A read-only file stops no write by root.
  it.skipIf(process.getuid?.() === 0)("if the list can't be written, the rename doesn't happen and home and favourites move back", async () => {
    await apiPost("/favourites/toggle", { path: "Work/A.md" });
    fs.chmodSync(path.join(v.secrets, "settings.json"), 0o400);
    const res = await form("/admin/sources/rename", { name: "Work", newName: "Job" });
    expect(res.status).toBe(500);
    expect((await api("/tree")).body.folders).toEqual(["Work"]);
    expect((await api("/state")).body.favourites).toEqual(["Work/A.md"]);
  });

  it("a rename onto a name a favourite already uses lists that favourite once", async () => {
    v.put(".mdvju/state.json", JSON.stringify({ homePath: null, favourites: ["Work/A.md", "Job/A.md"] }));
    expect((await form("/admin/sources/rename", { name: "Work", newName: "Job" })).status).toBe(303);
    expect((await api("/state")).body.favourites).toEqual(["Job/A.md"]);
  });

  it("a tick in the source while it's renamed isn't lost, and neither is the state", async () => {
    await apiPost("/favourites/toggle", { path: "Work/A.md" });
    const [tick, rename] = await Promise.all([
      apiPost("/file/checkbox", { path: "Work/A.md", line: 3, checked: true, expectedLine: "- [ ] task" }),
      form("/admin/sources/rename", { name: "Work", newName: "Job" }),
    ]);
    expect(rename.status).toBe(303);
    // The tick went to the old app (Work/...) or the new one (a 404 for the old name); either way nothing is half-written.
    if (tick.status === 200) expect(fs.readFileSync(path.join(path.dirname(v.root), "sources", "work-notes", "A.md"), "utf-8")).toContain("- [x] task");
    else expect(tick.status).toBe(404);
    expect((await api("/state")).body.favourites).toEqual(["Job/A.md"]);
    expect((await apiPost("/file/checkbox", { path: "Job/A.md", line: 3, checked: false, expectedLine: tick.status === 200 ? "- [x] task" : "- [ ] task" })).status).toBe(200);
  });
});

describe("unservedStateFolders", () => {
  it("names top-level folders home or favourites point into that are neither a source nor in the vault", () => {
    v.put("Notes/N.md", "# N\n");
    v.put(".mdvju/state.json", JSON.stringify({ homePath: "Gone/A.md", favourites: ["Notes/N.md", "Work/B.md", "Old/C.md", "Home.md"] }));
    expect(unservedStateFolders(v.root, ["Work"])).toEqual(["Gone", "Old"]);
    v.put(".mdvju/state.json", "{ corrupt");
    expect(unservedStateFolders(v.root, [])).toEqual([]);
  });
});

describe("moveStatePrefix", () => {
  it("moves only paths in that folder (not Workshop/), leaves a missing state file alone, and never writes over a corrupt one", () => {
    expect(moveStatePrefix(v.root, "Work", "Job")).toBe(false);
    expect(fs.existsSync(path.join(v.root, ".mdvju", "state.json"))).toBe(false);
    v.put(".mdvju/state.json", JSON.stringify({ homePath: "Workshop/A.md", favourites: ["Work", "Work/x.md", "Workshop/y.md", "a/Work/z.md"] }));
    expect(moveStatePrefix(v.root, "Work", "Job")).toBe(true);
    expect(JSON.parse(v.read(".mdvju/state.json"))).toEqual({ homePath: "Workshop/A.md", favourites: ["Job", "Job/x.md", "Workshop/y.md", "a/Work/z.md"] });
    v.put(".mdvju/state.json", "{ corrupt");
    expect(() => moveStatePrefix(v.root, "Job", "Work")).toThrow();
    expect(v.read(".mdvju/state.json")).toBe("{ corrupt");
  });
});

describe("validation", () => {
  beforeEach(async () => {
    folder("work-notes", { "A.md": "# A\n" });
    folder("other");
    fs.writeFileSync(path.join(v.secrets, "settings.json"), JSON.stringify({ version: 1, settings: {}, sources: [{ type: "folder", name: "Work", folder: "work-notes" }] }));
    await start();
  });

  it("refuses a folder outside SOURCES_DIR, by path or by a link, and writes nothing", async () => {
    fs.symlinkSync(v.outside, path.join(path.dirname(v.root), "sources", "escape"), "dir");
    const before = fs.readFileSync(path.join(v.secrets, "settings.json"), "utf-8");
    for (const f of ["../vault", "escape", "..", "work-notes/../../vault", "", "nope"]) {
      const res = await form("/admin/sources/add", { folder: f, name: "X" });
      expect(res.status, f).toBe(400);
    }
    expect(fs.readFileSync(path.join(v.secrets, "settings.json"), "utf-8")).toBe(before);
    expect((await get(h, "/admin/sources", cookie)).text).not.toContain("<option>escape</option>");
  });

  it("refuses a dot name, a slash, a duplicate, an over-long name and a folder already in use", async () => {
    for (const [body, message] of [
      [{ folder: "other", name: ".hidden" }, "may not start with"],
      [{ folder: "other", name: "a/b" }, "may not contain"],
      [{ folder: "other", name: "Work" }, "already"],
      [{ folder: "other", name: "x".repeat(61) }, "at most 60"],
      [{ folder: "work-notes", name: "Again" }, "is a source already"],
    ] as const) {
      const res = await form("/admin/sources/add", body);
      expect(res.status, body.name).toBe(400);
      expect(res.text, body.name).toContain(message);
    }
    expect((await api("/tree")).body.folders).toEqual(["Work"]);
  });

  it("shadowing the vault's own top-level folder needs the explicit tick", async () => {
    v.put("Notes/Mine.md", "# Mine\n");
    const refused = await form("/admin/sources/add", { folder: "other", name: "Notes" });
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("hide the vault&#39;s folder");
    expect((await api("/tree")).body.folders).toEqual(["Notes", "Work"]);
    expect((await form("/admin/sources/add", { folder: "other", name: "Notes", hideVaultFolder: "1" })).status).toBe(303);
    expect((await api("/tree", { path: "Notes" })).body.files).toEqual([]);
    // Renaming onto a vault folder needs it too.
    expect((await form("/admin/sources/rename", { name: "Work", newName: "Notes" })).status).toBe(400);
  });

  it("a rename refuses an invalid or taken name and changes nothing", async () => {
    expect((await form("/admin/sources/rename", { name: "Work", newName: ".x" })).status).toBe(400);
    expect((await form("/admin/sources/rename", { name: "Nope", newName: "Y" })).status).toBe(404);
    expect((await api("/tree")).body.folders).toEqual(["Work"]);
  });

  it("an entry of a type this server doesn't know is shown and can be removed", async () => {
    fs.writeFileSync(
      path.join(v.secrets, "settings.json"),
      JSON.stringify({ version: 1, settings: {}, sources: [{ type: "folder", name: "Work", folder: "work-notes" }, { type: "git", name: "Repo", url: "https://example.invalid/r.git" }] }),
    );
    await form("/admin/sources/add", { folder: "other", name: "Other" }); // applies the file
    const page = (await get(h, "/admin/sources", cookie)).text;
    expect(page).toContain("not known to this server version");
    expect((await form("/admin/sources/remove", { name: "Repo" })).status).toBe(303);
    expect(settings().sources.map((e: { name: string }) => e.name)).toEqual(["Work", "Other"]);
  });

  it("a change without the CSRF token is refused", async () => {
    expect((await post(h, "/admin/sources/remove", { name: "Work" }, cookie)).status).toBe(403);
    expect((await api("/tree")).body.folders).toEqual(["Work"]);
  });
});
