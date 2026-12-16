import { ConfigError } from "./config";
import * as fs from "fs";
import * as path from "path";

/**
 * The kinds of source a server can serve. Every type ends up as a local
 * folder of files (`root`): the index, the path rules, /tree and link
 * resolution only ever see that, so they don't know about types. Only
 * "folder" exists; remote types (a repository, a cloud folder) will add a
 * mirror folder kept up to date by `sync`.
 *
 * Kept this small on purpose: one registry object, no write method (remote
 * sources are read-only), no per-file methods, and `sync` has no caller
 * until a remote type needs one.
 */

/** What a source type gets from the environment. */
export interface SourceEnv {
  vaultRoot: string;
  sourcesDir: string | undefined;
}

/** The facts about a source beyond what the index knows, for GET /sources. */
export interface SourceDescription {
  /** Where it comes from, as the admin configured it: never a container path. */
  location: string;
  remote?: string;
  lastSyncMs?: number | null;
  syncError?: string;
}

export interface SourceInstance {
  /** A local folder with the source's files. */
  readonly root: string;
  /** Ticks are refused with 403. */
  readonly readOnly: boolean;
  describe(): SourceDescription;
  /** Remote types only: bring `root` up to date. Nothing calls it yet. */
  sync?(signal: AbortSignal): Promise<void>;
}

/** A source can't be served right now (its folder is missing): skipped with a warning, not fatal. */
export class SourceUnavailable extends Error {}

export interface SourceType<C> {
  type: string;
  label: string;
  /**
   * A settings entry's own fields, checked. Throws ConfigError for an entry
   * that can never work (the same message in the admin page and the log),
   * SourceUnavailable for one that can't be served now.
   */
  parseConfig(entry: Record<string, unknown>, env: SourceEnv): C;
  open(id: string, config: C): SourceInstance;
}

export interface FolderConfig {
  /** The resolved folder. */
  root: string;
  /** VAULT_ROOT itself, or a subfolder of SOURCES_DIR by name. */
  vault: boolean;
  folder?: string;
}

/** A local folder: VAULT_ROOT (`vault: true`) or one subfolder of SOURCES_DIR (`folder`). */
export const folderType: SourceType<FolderConfig> = {
  type: "folder",
  label: "Folder",
  parseConfig(entry, env) {
    const vault = entry.vault === true;
    if (entry.vault !== undefined && typeof entry.vault !== "boolean") throw new ConfigError('"vault" must be true or left out');
    if (vault && entry.folder !== undefined) throw new ConfigError('a folder source has either "vault": true or a "folder", not both');
    if (vault) return { root: env.vaultRoot, vault: true };
    if (entry.folder === undefined) throw new ConfigError('a folder source needs "vault": true or a "folder"');
    const found = folderSourceRoot(env.sourcesDir, entry.folder);
    if ("problem" in found) throw new SourceUnavailable(found.problem);
    return { root: found.root, vault: false, folder: entry.folder as string };
  },
  open(_id, config) {
    return {
      root: config.root,
      readOnly: false,
      describe: () => ({ location: config.vault ? "Main vault folder" : `Folder “${config.folder}” in the sources folder` }),
    };
  },
};

export const SOURCE_TYPES: Record<string, SourceType<unknown>> = { folder: folderType as SourceType<unknown> };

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
  if (!fs.statSync(real, { throwIfNoEntry: false })?.isDirectory()) return { problem: `${root} is not a folder` };
  // The resolved path, not the link: a link changed afterwards to point
  // elsewhere isn't followed (it's checked again on the next save or start).
  return { root: real };
}

