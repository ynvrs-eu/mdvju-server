// The admin Sources page (src/admin/sources-page.ts): the list of every
// source (the main vault included), add with the id shown first,
// reorder, rename (the name only) and remove, each applied live. Ids are
// written on the first save and never change, so home and favourites
// never move.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as path from "path";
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
const settingsFile = () => path.join(v.secrets, "settings.json");
const settings = () => (fs.existsSync(settingsFile()) ? JSON.parse(fs.readFileSync(settingsFile(), "utf-8")) : null);
const saveSettings = (sources: object[]) => fs.writeFileSync(settingsFile(), JSON.stringify({ version: 1, settings: {}, sources }));
const form = (url: string, body: Record<string, string>) => post(h, url, { _csrf: csrf, ...body }, cookie);
const state2 = () => path.join(v.root, ".mdvju/state2.json");
const fingerprint = (file: string) => (fs.existsSync(file) ? `${fs.readFileSync(file, "utf-8")}@${fs.statSync(file).mtimeMs}` : null);

/** Adds through both steps; returns the confirmation page's text and the final response. */
async function add(folderName: string, name = "") {
  const preview = await form("/admin/sources/add", { type: "folder", folder: folderName, name });
  if (preview.status !== 200) return { preview, done: preview };
  const id = /name="id" value="([^"]*)"/.exec(preview.text)![1];
  const done = await form("/admin/sources/add/confirm", { folder: folderName, name, id });
  return { preview, done };
}

beforeEach(() => {
  v = makeVault({ "Home.md": "# Home\n" });
});

afterEach(() => v.cleanup());

describe("with no saved list", () => {
  it("shows the derived list, the main vault first and marked, and viewing it saves nothing", async () => {
    folder("Work", { "A.md": "# A\n" });
    folder("Archive", { "Old.md": "# Old\n" });
    await start();
    expect((await api("/tree")).body.folders).toEqual(["vault", "Archive", "Work"]);
    const page = await get(h, "/admin/sources", cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("No list saved yet");
    expect(page.text).toContain("Main vault (from compose)");
    expect(page.text).toContain("<code>Archive</code>");
    expect(page.text).toContain("Main vault folder");
    expect(page.text).toContain("Folder “Work” in the sources folder");
    // The main vault has no Remove link; the others do.
    expect(page.text).not.toContain("/admin/sources/remove?id=vault");
    expect(page.text).toContain("/admin/sources/remove?id=Work");
    expect(settings()).toBeNull();
  });

  it("a folder mounted after startup can be added; the first change writes the whole list with explicit ids", async () => {
    folder("Work", { "A.md": "# A\n" });
    await start();
    folder("Later", { "L.md": "# L\n" });
    expect((await get(h, "/admin/sources", cookie)).text).toContain("<option>Later</option>");
    expect((await add("Later")).done.status).toBe(303);
    expect(settings().sources).toEqual([
      { id: "vault", name: "vault", type: "folder", vault: true },
      { id: "Work", name: "Work", type: "folder", folder: "Work" },
      { id: "Later", name: "Later", type: "folder", folder: "Later" },
    ]);
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work", "Later"]);
  });

  it("refuses the first save when a served source is a link out of SOURCES_DIR, which a saved list can't hold", async () => {
    folder("Work");
    fs.symlinkSync(v.outside, path.join(path.dirname(v.root), "sources", "Linked"), "dir");
    await start();
    expect((await api("/tree")).body.folders).toEqual(["vault", "Linked", "Work"]);
    const res = await form("/admin/sources/remove", { id: "Work" });
    expect(res.status).toBe(400);
    expect(res.text).toContain("can&#39;t be kept in a saved list");
    expect(settings()).toBeNull();
    // Removing the link itself is allowed, and saves the rest.
    expect((await form("/admin/sources/remove", { id: "Linked" })).status).toBe(303);
    expect(settings().sources.map((e: { id: string }) => e.id)).toEqual(["vault", "Work"]);
  });
});

describe("add", () => {
  it("shows the id before saving, and saves nothing until confirmed", async () => {
    folder("Work", { "A.md": "# A\n" });
    await start();
    folder("Other", { "O.md": "# O\n" });
    const preview = await form("/admin/sources/add", { type: "folder", folder: "Other", name: "Old Notes" });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain("<code>Old Notes</code>");
    expect(preview.text).not.toContain("With two sources");
    expect(settings()).toBeNull();
    expect((await form("/admin/sources/add/confirm", { folder: "Other", name: "Old Notes", id: "Old Notes" })).status).toBe(303);
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work", "Old Notes"]);
    expect((await api("/search", { q: "o.md" })).body.results).toContain("Old Notes/O.md");
  });

  it("the confirm step saves only the id it showed: if the list changed meanwhile, nothing is added", async () => {
    folder("Work");
    folder("old");
    saveSettings([{ id: "vault", type: "folder", vault: true }, { id: "Work", type: "folder", folder: "Work" }]);
    await start();
    folder("Other", { "O.md": "# O\n" });
    const preview = await form("/admin/sources/add", { type: "folder", folder: "Other", name: "Old" });
    expect(preview.text).toContain('name="id" value="Old"');
    // Meanwhile a source with the id Old is added (in another tab, say).
    saveSettings([{ id: "vault", type: "folder", vault: true }, { id: "Work", type: "folder", folder: "Work" }, { id: "Old", name: "Archive", type: "folder", folder: "old" }]);
    const before = fs.readFileSync(settingsFile(), "utf-8");
    const res = await form("/admin/sources/add/confirm", { folder: "Other", name: "Old", id: "Old" });
    expect(res.status).toBe(400);
    expect(res.text).toContain("changed meanwhile");
    expect(fs.readFileSync(settingsFile(), "utf-8")).toBe(before);
    // Without the id at all: refused too.
    expect((await form("/admin/sources/add/confirm", { folder: "Other", name: "Other" })).status).toBe(400);
  });

  it("numbers the id past the ids in use; the name stays as given", async () => {
    folder("Work");
    folder("work2");
    await start();
    const { preview } = await add("work2", "Work");
    // A name that's taken is refused; the id numbering applies to a free name whose id is taken.
    expect(preview.status).toBe(400);
    expect(preview.text).toContain("already");
    saveSettings([{ id: "vault", type: "folder", vault: true }, { id: "Work", name: "Job", type: "folder", folder: "Work" }]);
    expect((await add("work2", "Work")).done.status).toBe(303);
    expect(settings().sources.at(-1)).toEqual({ id: "Work-2", name: "Work", type: "folder", folder: "work2" });
  });

  it("making the second source says once what changes in the app; home and favourites move along by themselves", async () => {
    await start();
    expect((await api("/tree")).body.folders).toEqual([]);
    await apiPost("/home", { path: "Home.md" });
    await apiPost("/favourites/toggle", { path: "Home.md" });
    const before = fingerprint(state2());
    folder("Work", { "A.md": "# A\n" });
    const { preview, done } = await add("Work");
    expect(preview.text).toContain("With two sources, the app shows sources at the top");
    expect(done.status).toBe(303);
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work"]);
    expect((await api("/state")).body).toEqual({ homePath: "vault/Home.md", favourites: ["vault/Home.md"] });
    expect(fingerprint(state2())).toBe(before);
    folder("Third");
    expect((await add("Third")).preview.text).not.toContain("With two sources");
  });

  it("refuses a folder outside SOURCES_DIR, by path or by a link, a type that isn't built, and writes nothing", async () => {
    folder("work-notes");
    saveSettings([{ id: "vault", type: "folder", vault: true }, { id: "Work", type: "folder", folder: "work-notes" }]);
    await start();
    fs.symlinkSync(v.outside, path.join(path.dirname(v.root), "sources", "escape"), "dir");
    const before = fs.readFileSync(settingsFile(), "utf-8");
    for (const f of ["../vault", "escape", "..", "work-notes/../../vault", "", "nope"]) {
      expect((await form("/admin/sources/add", { type: "folder", folder: f, name: "X" })).status, f).toBe(400);
      expect((await form("/admin/sources/add/confirm", { folder: f, name: "X" })).status, f).toBe(400);
    }
    folder("other");
    expect((await form("/admin/sources/add", { type: "GitHub", folder: "other", name: "X" })).status).toBe(400);
    expect(fs.readFileSync(settingsFile(), "utf-8")).toBe(before);
    const page = (await get(h, "/admin/sources", cookie)).text;
    expect(page).not.toContain("<option>escape</option>");
    // The future types are listed, and can't be picked.
    for (const t of ["GitHub", "Forgejo", "Nextcloud", "OneDrive", "Google Drive"]) expect(page).toContain(`value="${t}" disabled`);
  });

  it("refuses a dot name, a slash, a taken name, an over-long name and a folder already in use", async () => {
    folder("work-notes");
    folder("other");
    saveSettings([{ id: "vault", type: "folder", vault: true }, { id: "Work", type: "folder", folder: "work-notes" }]);
    await start();
    for (const [body, message] of [
      [{ folder: "other", name: ".hidden" }, "may not start with"],
      [{ folder: "other", name: "a/b" }, "may not contain"],
      [{ folder: "other", name: "Work" }, "already"],
      [{ folder: "other", name: "vault" }, "already"],
      [{ folder: "other", name: "x".repeat(61) }, "at most 60"],
      [{ folder: "work-notes", name: "Again" }, "is a source already"],
    ] as const) {
      const res = await form("/admin/sources/add", { type: "folder", ...body });
      expect(res.status, body.name).toBe(400);
      expect(res.text, body.name).toContain(message);
    }
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work"]);
  });
});

describe("reorder, rename, remove", () => {
  beforeEach(async () => {
    folder("work-notes", { "A.md": "# A\n\n- [ ] task\n" });
    folder("archive", { "Old.md": "# Old\n" });
    saveSettings([
      { id: "vault", type: "folder", vault: true },
      { id: "Work", type: "folder", folder: "work-notes" },
      { id: "Archive", type: "folder", folder: "archive" },
    ]);
    await start();
    await apiPost("/home", { path: "Work/A.md" });
    await apiPost("/favourites/toggle", { path: "Archive/Old.md" });
  });

  it("↑/↓ change the order and keep every id; state isn't touched", async () => {
    const before = fingerprint(state2());
    expect((await form("/admin/sources/move", { id: "Archive", direction: "up" })).status).toBe(303);
    expect((await api("/tree")).body.folders).toEqual(["vault", "Archive", "Work"]);
    expect((await form("/admin/sources/move", { id: "vault", direction: "down" })).status).toBe(303);
    expect((await api("/tree")).body.folders).toEqual(["Archive", "vault", "Work"]);
    // At the end already: nothing changes.
    expect((await form("/admin/sources/move", { id: "Work", direction: "down" })).status).toBe(303);
    expect(settings().sources.map((e: { id: string }) => e.id)).toEqual(["Archive", "vault", "Work"]);
    expect((await api("/state")).body).toEqual({ homePath: "Work/A.md", favourites: ["Archive/Old.md"] });
    expect(fingerprint(state2())).toBe(before);
    expect((await form("/admin/sources/move", { id: "Nope", direction: "up" })).status).toBe(404);
  });

  it("rename changes only the name: paths, home, favourites and the state file stay", async () => {
    const before = fingerprint(state2());
    const page = await get(h, "/admin/sources/rename?id=Work", cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("The id <code>Work</code> stays");
    expect((await form("/admin/sources/rename", { id: "Work", newName: "Job" })).status).toBe(303);
    expect(settings().sources[1]).toEqual({ id: "Work", name: "Job", type: "folder", folder: "work-notes" });
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work", "Archive"]);
    expect((await api("/sources")).body.sources.map((s: { name: string }) => s.name)).toEqual(["vault", "Job", "Archive"]);
    expect((await api("/state")).body).toEqual({ homePath: "Work/A.md", favourites: ["Archive/Old.md"] });
    expect(fingerprint(state2())).toBe(before);
    // The main vault can be renamed too.
    expect((await form("/admin/sources/rename", { id: "vault", newName: "Notes" })).status).toBe(303);
    expect((await api("/sources")).body.sources[0]).toMatchObject({ id: "vault", name: "Notes" });
  });

  it("rename refuses an invalid or taken name, or an unknown source, and changes nothing", async () => {
    const before = fs.readFileSync(settingsFile(), "utf-8");
    expect((await form("/admin/sources/rename", { id: "Work", newName: ".x" })).status).toBe(400);
    expect((await form("/admin/sources/rename", { id: "Work", newName: "Archive" })).status).toBe(400);
    expect((await form("/admin/sources/rename", { id: "Nope", newName: "Y" })).status).toBe(404);
    expect(fs.readFileSync(settingsFile(), "utf-8")).toBe(before);
  });

  it("remove hides the source; its favourites are kept and come back when it's added again with the same id", async () => {
    const page = await get(h, "/admin/sources/remove?id=Archive", cookie);
    expect(page.text).toContain("Favourites in it are kept");
    expect((await form("/admin/sources/remove", { id: "Archive" })).status).toBe(303);
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work"]);
    expect((await api("/state")).body).toEqual({ homePath: "Work/A.md", favourites: [] });
    expect(fs.existsSync(path.join(path.dirname(v.root), "sources", "archive", "Old.md"))).toBe(true);
    expect((await get(h, "/admin/sources", cookie)).text).toContain("<option>archive</option>");
    expect((await add("archive", "Archive")).done.status).toBe(303);
    expect((await api("/state")).body).toEqual({ homePath: "Work/A.md", favourites: ["Archive/Old.md"] });
  });

  it("the main vault can't be removed", async () => {
    const page = await get(h, "/admin/sources/remove?id=vault", cookie);
    expect(page.status).toBe(400);
    expect(page.text).toContain("docker-compose.yml");
    expect((await form("/admin/sources/remove", { id: "vault" })).status).toBe(400);
    expect(settings().sources.map((e: { id: string }) => e.id)).toEqual(["vault", "Work", "Archive"]);
  });

  it("a tick in a source while the list changes isn't lost", async () => {
    const [tick] = await Promise.all([
      apiPost("/file/checkbox", { path: "Work/A.md", line: 3, checked: true, expectedLine: "- [ ] task" }),
      form("/admin/sources/rename", { id: "Work", newName: "Job" }),
    ]);
    expect(tick.status).toBe(200);
    expect(fs.readFileSync(path.join(path.dirname(v.root), "sources", "work-notes", "A.md"), "utf-8")).toContain("- [x] task");
  });

  it("an entry of a type this server doesn't know is shown, kept on other changes, and can be removed", async () => {
    saveSettings([
      { id: "vault", type: "folder", vault: true },
      { id: "Work", type: "folder", folder: "work-notes" },
      { id: "Repo", type: "git", url: "https://example.invalid/r.git" },
    ]);
    await form("/admin/sources/move", { id: "Repo", direction: "up" }); // applies the file
    const page = (await get(h, "/admin/sources", cookie)).text;
    expect(page).toContain("not known to this server version");
    expect(page).toContain("not served: see the log");
    expect(settings().sources.map((e: { id: string }) => e.id)).toEqual(["vault", "Repo", "Work"]);
    expect(settings().sources[1]).toEqual({ id: "Repo", type: "git", url: "https://example.invalid/r.git" });
    expect((await form("/admin/sources/remove", { id: "Repo" })).status).toBe(303);
    expect(settings().sources.map((e: { id: string }) => e.id)).toEqual(["vault", "Work"]);
  });

  it("a change without the CSRF token is refused", async () => {
    expect((await post(h, "/admin/sources/remove", { id: "Work" }, cookie)).status).toBe(403);
    expect((await post(h, "/admin/sources/move", { id: "Work", direction: "up" }, cookie)).status).toBe(403);
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work", "Archive"]);
  });
});

describe("a list saved before ids existed", () => {
  it("gets ids from the names, keeping the paths it had; the next save writes them", async () => {
    folder("work-notes", { "A.md": "# A\n" });
    folder("other");
    saveSettings([{ type: "folder", name: "Work", folder: "work-notes" }]);
    await start();
    expect((await api("/tree")).body.folders).toEqual(["vault", "Work"]);
    expect((await add("other", "Other")).done.status).toBe(303);
    expect(settings().sources).toEqual([
      { id: "vault", name: "vault", type: "folder", vault: true },
      { id: "Work", name: "Work", type: "folder", folder: "work-notes" },
      { id: "Other", name: "Other", type: "folder", folder: "other" },
    ]);
  });
});
