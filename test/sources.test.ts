// src/sources.ts: the folder sources under SOURCES_DIR, and how an API path
// maps to a source and back.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { folderSources, openSources, type Source } from "../src/sources";
import { makeVault, type TestVault } from "./support";

let v: TestVault;
let dir: string;

beforeEach(() => {
  v = makeVault();
  dir = path.join(path.dirname(v.root), "sources");
  fs.mkdirSync(dir);
});

afterEach(() => v.cleanup());

describe("folderSources", () => {
  it("makes each subfolder a source named after it, sorted by name", () => {
    fs.mkdirSync(path.join(dir, "Work"));
    fs.mkdirSync(path.join(dir, "Archive"));
    fs.writeFileSync(path.join(dir, "notes.md"), "a file, not a source");
    expect(folderSources(dir)).toEqual([
      { name: "Archive", root: path.join(dir, "Archive") },
      { name: "Work", root: path.join(dir, "Work") },
    ]);
  });

  it("skips a name starting with a dot, with a warning", () => {
    fs.mkdirSync(path.join(dir, ".hidden"));
    fs.mkdirSync(path.join(dir, "Work"));
    const warnings: string[] = [];
    expect(folderSources(dir, (m) => warnings.push(m)).map((s) => s.name)).toEqual(["Work"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(".hidden");
  });

  it("gives none for a missing, unset or empty folder", () => {
    expect(folderSources(path.join(dir, "missing"))).toEqual([]);
    expect(folderSources(undefined)).toEqual([]);
    expect(folderSources(dir)).toEqual([]);
  });

  it("counts a symlink to a folder, not one to a file or a broken one", () => {
    fs.symlinkSync(v.outside, path.join(dir, "Linked"), "dir");
    fs.writeFileSync(path.join(v.outside, "f.md"), "x");
    fs.symlinkSync(path.join(v.outside, "f.md"), path.join(dir, "File"));
    fs.symlinkSync(path.join(v.outside, "gone"), path.join(dir, "Broken"));
    expect(folderSources(dir)).toEqual([{ name: "Linked", root: path.join(dir, "Linked") }]);
  });
});

describe("openSources: locate and toPath", () => {
  const work: Source = { name: "Work", root: "/sources/Work" };
  const sources = openSources("/vault", [work]);
  const main = sources.all[0];

  it("lists the default source first", () => {
    expect(sources.all).toEqual([{ name: "", root: "/vault" }, work]);
  });

  it("maps a path under a source's name into that source, and back", () => {
    for (const rel of ["A.md", "Sub/B.md", "pic.png"]) {
      const located = sources.locate(`Work/${rel}`);
      expect(located).toEqual({ source: work, rel });
      expect(sources.toPath(located!.source, located!.rel)).toBe(`Work/${rel}`);
    }
  });

  it("maps every other path to the default source, unchanged", () => {
    for (const p of ["A.md", "Sub/B.md", "Workshop/C.md", "work/D.md", ""]) {
      const located = sources.locate(p);
      expect(located).toEqual({ source: main, rel: p });
      expect(sources.toPath(located!.source, located!.rel)).toBe(p);
    }
  });

  it("locates a source's own name to its root", () => {
    expect(sources.locate("Work")).toEqual({ source: work, rel: "" });
    expect(sources.locate("/Work/")).toEqual({ source: work, rel: "" });
    expect(sources.toPath(work, "")).toBe("Work");
  });

  it("normalizes a path into a source as the path rules do", () => {
    expect(sources.locate("/Work//Sub/A.md")).toEqual({ source: work, rel: "Sub/A.md" });
  });

  it("refuses a dot segment, in a source or not", () => {
    expect(sources.locate("Work/../A.md")).toBeNull();
    expect(sources.locate("Work/.obsidian/x.json")).toBeNull();
    expect(sources.locate("../etc/passwd")).toBeNull();
  });

  it("shadows only the default's top-level entries named like a source", () => {
    expect(sources.shadowed("Work")).toBe(true);
    expect(sources.shadowed("Work/A.md")).toBe(true);
    expect(sources.shadowed("Workshop/A.md")).toBe(false);
    expect(sources.shadowed("Sub/Work/A.md")).toBe(false);
    expect(openSources("/vault").shadowed("Work")).toBe(false);
  });
});
