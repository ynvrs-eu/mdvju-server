import * as fs from "fs";
import * as path from "path";
import { normalizeVaultPath } from "../shared/vault-path-rules";
import { splitSourcePath } from "../shared/source-paths";
import { folderType, type SourceDescription } from "./source-types";
import { createVaultIndex, type IndexedNote, type IndexSnapshot, type VaultIndex } from "./vault-index";

/**
 * The sources a server serves: every folder of notes, the vault from
 * VAULT_ROOT included, is a source with a stable id, a display name and a
 * type (source-types.ts).
 *
 * With one source the API's paths are the source's own, as before there
 * were sources. With two or more, the top level is the list of sources and
 * every API path is "<id>/<path in the source>". Nothing else is mixed in
 * at the top, so a source's id never clashes with a folder of the vault.
 */
export interface Source {
  /** Set when the source is created, never changed: the path prefix, and the source in links and stored state. */
  id: string;
  /** What the app shows; may change at any time. */
  name: string;
  type: string;
  /** A local folder holding the source's files. */
  root: string;
  /** Ticks refused with 403. */
  readOnly: boolean;
  /** The source from VAULT_ROOT: where state2.json lives, and where unprefixed (legacy) paths and links belong. */
  primary: boolean;
  describe(): SourceDescription;
}

/**
 * The folders under `sourcesDir`: every immediate subdirectory (a
 * directory, or a symlink to one), sorted by name. Read once, at startup.
 * Unset, missing or empty: none. A name starting with "." is skipped with
 * a warning, since the dot rule would refuse every path in it.
 */
export function sourcesDirFolders(sourcesDir: string | undefined, warn: (message: string) => void = console.warn): { folder: string; root: string }[] {
  if (!sourcesDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sourcesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const folders: { folder: string; root: string }[] = [];
  for (const entry of entries) {
    const root = path.join(sourcesDir, entry.name);
    const isDir = entry.isDirectory() || (entry.isSymbolicLink() && (statOrNull(root)?.isDirectory() ?? false));
    if (!isDir) continue;
    if (entry.name.startsWith(".")) {
      warn(`sources: skipped ${root}: a source's name may not start with "."`);
      continue;
    }
    folders.push({ folder: entry.name, root });
  }
  return folders.sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
}

const SOURCE_NAME_MAX = 60;

/**
 * Why a source id or name can't be used, or null if it can. An id is a
 * path segment, so the path rules must accept it (no "/", "\\", leading
 * "."); a name follows the same rules, so it can always become an id. Not
 * empty, at most 60 characters, no control or format characters (the
 * device-name rules).
 */
export function sourceNameProblem(name: string, what: "name" | "id" = "name"): string | null {
  if (name.trim() === "") return `a source needs ${what === "id" ? "an id" : "a name"}`;
  if (name !== name.trim()) return `a source's ${what} may not start or end with a space`;
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) return `a source's ${what} may not contain control characters`;
  if (/[/\\]/.test(name)) return `a source's ${what} may not contain "/" or "\\"`;
  if (name.startsWith(".")) return `a source's ${what} may not start with "."`;
  if (Array.from(name).length > SOURCE_NAME_MAX) return `a source's ${what} may be at most ${SOURCE_NAME_MAX} characters`;
  return null;
}

/**
 * `bases` made unique, in order: the first of a name keeps it, a later one
 * gets the lowest number from 2 on (`<base><sep><n>`) that is neither
 * taken already nor one of `bases` itself, nor in `taken`. Ids number with
 * "-" (no encoding needed in a URL), display names with " ".
 */
export function numbered(bases: readonly string[], sep: "-" | " ", taken: Iterable<string> = []): string[] {
  const used = new Set(taken);
  const reserved = new Set(bases);
  return bases.map((base) => {
    let name = base;
    if (used.has(name)) {
      let n = 2;
      while (used.has(`${base}${sep}${n}`) || reserved.has(`${base}${sep}${n}`)) n++;
      name = `${base}${sep}${n}`;
    }
    used.add(name);
    return name;
  });
}

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/**
 * A folder source: the vault (`primary`) or a subfolder of SOURCES_DIR
 * named `folder`. For a plain folder served on its own (openVault over a
 * path, tests); config.ts builds the configured ones.
 */
export function folderSource(id: string, root: string, options: { name?: string; primary?: boolean; folder?: string } = {}): Source {
  const primary = options.primary ?? false;
  const instance = folderType.open(id, { root, vault: primary, folder: options.folder ?? path.basename(root) });
  return { id, name: options.name ?? id, type: folderType.type, root, readOnly: instance.readOnly, primary, describe: () => instance.describe() };
}

/** A vault folder served on its own: one source, its id the folder's name. */
export function vaultOnly(vaultRoot: string): Sources {
  const base = path.basename(path.resolve(vaultRoot));
  return openSources([folderSource(sourceNameProblem(base) === null ? base : "vault", vaultRoot, { primary: true })]);
}

export interface Sources {
  /** In the configured order. */
  all: Source[];
  /** The source from VAULT_ROOT. */
  primary: Source;
  /** Two or more sources: every API path starts with "<id>/". */
  prefixed: boolean;
  byId(id: string): Source | undefined;
  /**
   * Which source an API path is in, and the path inside it. Null if the
   * path rules refuse it, or (prefixed) it names no source. With one
   * source the path is passed on as it is, as before there were sources.
   */
  locate(apiPath: string): { source: Source; rel: string } | null;
  /** A source-relative path as the API names it now. */
  toPath(source: Source, rel: string): string;
  /** An API path as it is stored ("<id>/<rel>"), or null if locate refuses it. */
  toStored(apiPath: string): string | null;
  /** A stored path as the API names it now, or null if its source isn't served. */
  fromStored(stored: string): string | null;
}

export function openSources(all: Source[]): Sources {
  if (all.length === 0) throw new Error("no sources");
  const primary = all.find((s) => s.primary) ?? all[0];
  const byId = new Map(all.map((s) => [s.id, s]));
  const prefixed = all.length > 1;
  const sources: Sources = {
    all,
    primary,
    prefixed,
    byId: (id) => byId.get(id),
    locate(apiPath) {
      const normalized = normalizeVaultPath(apiPath);
      if (normalized === null) return null;
      if (!prefixed) return { source: all[0], rel: apiPath };
      const { id, rel } = splitSourcePath(normalized);
      const source = byId.get(id);
      return source === undefined ? null : { source, rel };
    },
    toPath(source, rel) {
      if (!prefixed) return rel;
      return rel === "" ? source.id : `${source.id}/${rel}`;
    },
    toStored(apiPath) {
      const located = sources.locate(apiPath);
      return located === null ? null : `${located.source.id}/${located.rel}`;
    },
    fromStored(stored) {
      const { id, rel } = splitSourcePath(stored);
      const source = byId.get(id);
      return source === undefined ? null : sources.toPath(source, rel);
    },
  };
  return sources;
}

export interface SourcesIndex extends VaultIndex {
  /** One source's own index, with source-relative paths: what a link in that source is resolved on. */
  of(source: Source): VaultIndex;
}

/**
 * One vault index per source, and their union with API paths for
 * /search, /paths and /recent. With one source, get() and fresh() return
 * its index's own snapshot, uncopied, as before there were sources. The
 * union is rebuilt only when a source's snapshot changed.
 */
export function createSourcesIndex(sources: Sources, ttlMs?: number): SourcesIndex {
  const views = new Map<Source, VaultIndex>();
  for (const source of sources.all) views.set(source, createVaultIndex(source.root, ttlMs));
  const all = sources.all.map((s) => views.get(s)!);
  if (all.length === 1) return { ...all[0], of: () => all[0] };

  let last: { parts: IndexSnapshot[]; union: IndexSnapshot } | null = null;
  const union = (parts: IndexSnapshot[]): IndexSnapshot => {
    if (last === null || parts.some((p, i) => p !== last!.parts[i])) {
      last = { parts, union: combine(sources, parts) };
    }
    return last.union;
  };
  return {
    get: async () => union(await Promise.all(all.map((i) => i.get()))),
    fresh: async () => union(await Promise.all(all.map((i) => i.fresh()))),
    of: (source) => views.get(source)!,
  };
}

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The sources' snapshots (in `sources.all` order) as one, with API paths, sorted as an index sorts. */
function combine(sources: Sources, parts: IndexSnapshot[]): IndexSnapshot {
  const notes: IndexedNote[] = [];
  const files: string[] = [];
  const folders: string[] = [];
  const displayable = new Set<string>();
  sources.all.forEach((source, i) => {
    const s = parts[i];
    const at = (rel: string) => sources.toPath(source, rel);
    folders.push(source.id);
    for (const n of s.notes) notes.push({ ...n, path: at(n.path) });
    for (const f of s.files) files.push(at(f));
    for (const f of s.folders) folders.push(at(f));
    for (const d of s.displayable) displayable.add(at(d));
  });
  notes.sort((a, b) => byPath(a.path, b.path));
  return { notes, files: files.sort(byPath), folders: folders.sort(byPath), displayable };
}
