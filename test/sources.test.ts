// src/sources.ts: the folders under SOURCES_DIR, id and name numbering,
// and how an API path maps to a source and back, with one source and with
// two or more.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { folderSource, numbered, openSources, sourceNameProblem, sourcesDirFolders } from "../src/sources";
import { makeVault, type TestVault } from "./support";

let v: TestVault;
let dir: string;

beforeEach(() => {
  v = makeVault();
  dir = path.join(path.dirname(v.root), "sources");
  fs.mkdirSync(dir);
});

afterEach(() => v.cleanup());

describe("sourcesDirFolders", () => {
  it("lists each subfolder, sorted by name", () => {
    fs.mkdirSync(path.join(dir, "Work"));
    fs.mkdirSync(path.join(dir, "Archive"));
    fs.writeFileSync(path.join(dir, "notes.md"), "a file, not a source");
    expect(sourcesDirFolders(dir)).toEqual([
      { folder: "Archive", root: path.join(dir, "Archive") },
      { folder: "Work", root: path.join(dir, "Work") },
    ]);
  });

  it("skips a name starting with a dot, with a warning", () => {
    fs.mkdirSync(path.join(dir, ".hidden"));
    fs.mkdirSync(path.join(dir, "Work"));
    const warnings: string[] = [];
    expect(sourcesDirFolders(dir, (m) => warnings.push(m)).map((s) => s.folder)).toEqual(["Work"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(".hidden");
  });

  it("gives none for a missing, unset or empty folder", () => {
    expect(sourcesDirFolders(path.join(dir, "missing"))).toEqual([]);
    expect(sourcesDirFolders(undefined)).toEqual([]);
    expect(sourcesDirFolders(dir)).toEqual([]);
  });

  it("counts a symlink to a folder, not one to a file or a broken one", () => {
    fs.symlinkSync(v.outside, path.join(dir, "Linked"), "dir");
    fs.writeFileSync(path.join(v.outside, "f.md"), "x");
    fs.symlinkSync(path.join(v.outside, "f.md"), path.join(dir, "File"));
    fs.symlinkSync(path.join(v.outside, "gone"), path.join(dir, "Broken"));
    expect(sourcesDirFolders(dir)).toEqual([{ folder: "Linked", root: path.join(dir, "Linked") }]);
  });
});

describe("numbered", () => {
  it("keeps the first of a name and numbers the later ones in order: ids with -, names with a space", () => {
    expect(numbered(["vault", "Work", "vault"], "-")).toEqual(["vault", "Work", "vault-2"]);
    expect(numbered(["vault", "Work", "vault"], " ")).toEqual(["vault", "Work", "vault 2"]);
    expect(numbered(["a", "a", "a", "a"], "-")).toEqual(["a", "a-2", "a-3", "a-4"]);
  });

  it("skips a number another source has as its own name (a gap)", () => {
    expect(numbered(["vault", "vault", "vault-2"], "-")).toEqual(["vault", "vault-3", "vault-2"]);
    expect(numbered(["vault", "vault-2", "vault"], "-")).toEqual(["vault", "vault-2", "vault-3"]);
  });

  it("numbers past names already taken", () => {
    expect(numbered(["Work"], "-", ["Work", "Work-2"])).toEqual(["Work-3"]);
    expect(numbered(["New"], "-", ["Work"])).toEqual(["New"]);
  });
});

describe("sourceNameProblem", () => {
  it("accepts a path segment, refuses what the path rules would", () => {
    expect(sourceNameProblem("Old Notes")).toBeNull();
    expect(sourceNameProblem("vault-2", "id")).toBeNull();
    expect(sourceNameProblem("", "id")).toBe("a source needs an id");
    expect(sourceNameProblem("a/b", "id")).toContain('"/"');
    expect(sourceNameProblem(".x")).toContain('"."');
    expect(sourceNameProblem(" x")).toContain("space");
    expect(sourceNameProblem("a\u0007b")).toContain("control");
    expect(sourceNameProblem("x".repeat(61))).toContain("60");
  });
});

describe("one source: paths as before there were sources", () => {
  const vault = folderSource("vault", "/vault", { primary: true });
  const sources = openSources([vault]);

  it("isn't prefixed; every path is the source's own, passed on as given", () => {
    expect(sources.prefixed).toBe(false);
    expect(sources.primary).toBe(vault);
    for (const p of ["A.md", "Sub/B.md", "/Sub//B.md", "vault/C.md", ""]) {
      expect(sources.locate(p)).toEqual({ source: vault, rel: p });
      expect(sources.toPath(vault, p)).toBe(p);
    }
  });

  it("refuses a dot segment", () => {
    expect(sources.locate("../etc/passwd")).toBeNull();
    expect(sources.locate(".obsidian/x.json")).toBeNull();
  });

  it("stores paths with the id, and reads them back without it", () => {
    expect(sources.toStored("Notes/A.md")).toBe("vault/Notes/A.md");
    expect(sources.fromStored("vault/Notes/A.md")).toBe("Notes/A.md");
    expect(sources.fromStored("Work/A.md")).toBeNull(); // not served: hidden
  });
});

describe("two or more sources: every path starts with the id", () => {
  const vault = folderSource("vault", "/vault", { primary: true });
  const work = folderSource("Work", "/sources/Work");
  const sources = openSources([work, vault]);

  it("is prefixed; the primary is the vault's, wherever it is in the order", () => {
    expect(sources.prefixed).toBe(true);
    expect(sources.primary).toBe(vault);
    expect(sources.all).toEqual([work, vault]);
  });

  it("maps a path to the source its first segment names, and back", () => {
    for (const [source, id] of [
      [work, "Work"],
      [vault, "vault"],
    ] as const) {
      for (const rel of ["A.md", "Sub/B.md", "pic.png"]) {
        expect(sources.locate(`${id}/${rel}`)).toEqual({ source, rel });
        expect(sources.toPath(source, rel)).toBe(`${id}/${rel}`);
      }
    }
  });

  it("a source's id alone is its root", () => {
    expect(sources.locate("Work")).toEqual({ source: work, rel: "" });
    expect(sources.locate("/Work/")).toEqual({ source: work, rel: "" });
    expect(sources.toPath(work, "")).toBe("Work");
  });

  it("refuses a path that names no source: there is no fallback to the vault", () => {
    for (const p of ["A.md", "Workshop/C.md", "work/D.md", "Notes/x.md"]) expect(sources.locate(p)).toBeNull();
  });

  it("a vault folder named like a source is the vault's, under the vault's id", () => {
    expect(sources.locate("vault/Work/A.md")).toEqual({ source: vault, rel: "Work/A.md" });
  });

  it("normalizes as the path rules do, and refuses a dot segment", () => {
    expect(sources.locate("/Work//Sub/A.md")).toEqual({ source: work, rel: "Sub/A.md" });
    expect(sources.locate("Work/../A.md")).toBeNull();
    expect(sources.locate("Work/.obsidian/x.json")).toBeNull();
  });

  it("stores and reads back the same canonical form as with one source", () => {
    expect(sources.toStored("vault/Notes/A.md")).toBe("vault/Notes/A.md");
    expect(sources.toStored("Work/A.md")).toBe("Work/A.md");
    expect(sources.toStored("Notes/A.md")).toBeNull();
    expect(sources.fromStored("vault/Notes/A.md")).toBe("vault/Notes/A.md");
    expect(sources.fromStored("Gone/A.md")).toBeNull();
  });
});
