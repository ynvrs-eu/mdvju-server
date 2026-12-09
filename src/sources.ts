import * as fs from "fs";
import * as path from "path";
import { normalizeVaultPath } from "../shared/vault-path-rules";
import { createVaultIndex, type IndexedNote, type IndexSnapshot, type VaultIndex } from "./vault-index";

/**
 * A note source: a local folder of files the server serves. The default
 * source is VAULT_ROOT, at the API's root, exactly as before there were
 * sources. Every other source shows up as a top-level folder named after
 * it, so its files' API paths are "<name>/<path inside the source>".
 *
 * Plain data on purpose: the path rules, the index, reads, writes and
 * /tree all work on "a folder of files" already. A later source type (a
 * git clone, #55) fits by producing such a folder.
 */
export interface Source {
  /** "" for the default source; otherwise its top-level folder name. */
  name: string;
  /** A local folder holding the source's files. */
  root: string;
}

/**
 * The folder sources: every immediate subdirectory of `sourcesDir` (a
 * directory, or a symlink to one) is a source named after it. Read once,
 * at startup. Unset, missing or empty: none. A name starting with "." is
 * skipped with a warning, since the dot rule would refuse every path in it.
 */
export function folderSources(sourcesDir: string | undefined, warn: (message: string) => void = console.warn): Source[] {
  if (!sourcesDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sourcesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const sources: Source[] = [];
  for (const entry of entries) {
    const root = path.join(sourcesDir, entry.name);
    const isDir = entry.isDirectory() || (entry.isSymbolicLink() && (statOrNull(root)?.isDirectory() ?? false));
    if (!isDir) continue;
    if (entry.name.startsWith(".")) {
      warn(`sources: skipped ${root}: a source's name may not start with "."`);
      continue;
    }
    sources.push({ name: entry.name, root });
  }
  return sources.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const SOURCE_NAME_MAX = 60;

/**
 * Why a source name can't be used, or null if it can: the name is the
 * top-level folder the app shows, so it must be one path segment the path
 * rules accept (no "/", "\\", leading "."), not empty, at most 60
 * characters, without control or format characters (the device-name rules).
 */
export function sourceNameProblem(name: string): string | null {
  if (name.trim() === "") return "a source needs a name";
  if (name !== name.trim()) return "a source's name may not start or end with a space";
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) return "a source's name may not contain control characters";
  if (/[/\\]/.test(name)) return 'a source\'s name may not contain "/" or "\\"';
  if (name.startsWith(".")) return 'a source\'s name may not start with "."';
  if (Array.from(name).length > SOURCE_NAME_MAX) return `a source's name may be at most ${SOURCE_NAME_MAX} characters`;
  return null;
}

/**
 * The folder a "folder" source entry names: a subfolder of `sourcesDir`,
 * one level, which must stay inside `sourcesDir` once symlinks are
 * resolved. Returns its path, or why it can't be used.
 */
export function folderSourceRoot(sourcesDir: string | undefined, folder: unknown): { root: string } | { problem: string } {
  if (!sourcesDir) return { problem: "SOURCES_DIR is not set" };
  if (typeof folder !== "string" || folder === "" || folder === "." || folder === ".." || /[/\\\0]/.test(folder)) {
    return { problem: `not a folder name inside SOURCES_DIR: ${JSON.stringify(folder)}` };
  }
  const root = path.join(sourcesDir, folder);
  let real: string;
  let realDir: string;
  try {
    realDir = fs.realpathSync(sourcesDir);
    real = fs.realpathSync(root);
  } catch {
    return { problem: `the folder ${root} doesn't exist` };
  }
  const rel = path.relative(realDir, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return { problem: `the folder ${root} leads outside ${sourcesDir}` };
  if (!statOrNull(real)?.isDirectory()) return { problem: `${root} is not a folder` };
  // The resolved path, not the link: a link changed afterwards to point
  // elsewhere isn't followed (it's checked again on the next save or start).
  return { root: real };
}

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

export interface Sources {
  /** The default source first, then the extra sources. */
  all: Source[];
  /** The extra sources' names, which the default source's own top-level entries of the same name are hidden behind (shadowing). */
  names: ReadonlySet<string>;
  /** Which source an API path is in, and the path inside it. Null if the path rules refuse it. */
  locate(apiPath: string): { source: Source; rel: string } | null;
  /** A source-relative path as the API names it: "<name>/<rel>", or rel itself for the default source. */
  toPath(source: Source, rel: string): string;
  /** Whether an API path of the default source is hidden behind an extra source of the same name. */
  shadowed(defaultRel: string): boolean;
}

export function openSources(vaultRoot: string, extra: Source[] = []): Sources {
  const main: Source = { name: "", root: vaultRoot };
  const byName = new Map(extra.map((s) => [s.name, s]));
  const firstSegment = (p: string) => p.split("/", 1)[0];
  return {
    all: [main, ...extra],
    names: new Set(byName.keys()),
    locate(apiPath) {
      const normalized = normalizeVaultPath(apiPath);
      if (normalized === null) return null;
      const source = byName.get(firstSegment(normalized));
      if (source === undefined) return { source: main, rel: apiPath };
      return { source, rel: normalized.slice(source.name.length + 1) };
    },
    toPath(source, rel) {
      if (source.name === "") return rel;
      return rel === "" ? source.name : `${source.name}/${rel}`;
    },
    shadowed(defaultRel) {
      return byName.size > 0 && byName.has(firstSegment(defaultRel));
    },
  };
}

export interface SourcesIndex extends VaultIndex {
  /** One source's own index, with source-relative paths: what a link in that source is resolved on. */
  of(source: Source): VaultIndex;
}

/**
 * One vault index per source, and their union with API paths for
 * /search, /paths and /recent. The default source's shadowed entries are
 * left out of both. With no extra sources, get() and fresh() return the
 * default index's own snapshot, uncopied, as before there were sources.
 * The union is rebuilt only when a source's snapshot changed.
 */
export function createSourcesIndex(sources: Sources, ttlMs?: number): SourcesIndex {
  const views = new Map<Source, VaultIndex>();
  for (const source of sources.all) {
    const index = createVaultIndex(source.root, ttlMs);
    views.set(source, source.name === "" && sources.names.size > 0 ? memoised(index, (s) => withoutShadowed(s, sources)) : index);
  }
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

/** `index` with each snapshot passed through `map`, the result kept while the snapshot stays the same object. */
function memoised(index: VaultIndex, map: (s: IndexSnapshot) => IndexSnapshot): VaultIndex {
  let last: { from: IndexSnapshot; to: IndexSnapshot } | null = null;
  const apply = (s: IndexSnapshot) => {
    if (last?.from !== s) last = { from: s, to: map(s) };
    return last.to;
  };
  return {
    get: async () => apply(await index.get()),
    fresh: async () => apply(await index.fresh()),
  };
}

function withoutShadowed(s: IndexSnapshot, sources: Sources): IndexSnapshot {
  const keep = (p: string) => !sources.shadowed(p);
  return {
    notes: s.notes.filter((n) => keep(n.path)),
    files: s.files.filter(keep),
    folders: s.folders.filter(keep),
    displayable: new Set([...s.displayable].filter(keep)),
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
    if (source.name !== "") folders.push(source.name);
    for (const n of s.notes) notes.push({ ...n, path: at(n.path) });
    for (const f of s.files) files.push(at(f));
    for (const f of s.folders) folders.push(at(f));
    for (const d of s.displayable) displayable.add(at(d));
  });
  notes.sort((a, b) => byPath(a.path, b.path));
  return { notes, files: files.sort(byPath), folders: folders.sort(byPath), displayable };
}
