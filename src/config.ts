import express from "express";
import * as fs from "fs";
import * as path from "path";
import { parseDemoPairing, type DemoPairing } from "./devices";
import type { SettingsFile, SourceEntry, StoredSettings } from "./settings";
import { SOURCE_TYPES, SourceUnavailable, type FolderConfig, type SourceEnv, type SourceInstance } from "./source-types";
import { numbered, sourceNameProblem, sourcesDirFolders, type Source } from "./sources";

/**
 * The server's configuration, from the environment and the settings file
 * the admin UI writes (settings.ts). Startup and every save from the UI
 * call resolveConfig, so the UI refuses an invalid value with the same
 * message the log gives at startup, before anything is applied.
 *
 * The environment wins over the file when it is set (non-empty): `.env`
 * is what the admin wrote by hand, or what a config-as-code install
 * declares, and must never silently stop meaning something. Compose passes
 * `${X:-}`, so an unset variable arrives as "", which counts as unset.
 */

/** The settings the admin UI can edit, by env var name, with their key in the settings file. */
export const EDITABLE = {
  PUBLIC_URL: "publicUrl",
  TRUST_PROXY: "trustProxy",
  CORS_ORIGIN: "corsOrigin",
  AUTH_TOKEN: "authToken",
  DEMO_PAIRING_CODE: "demoPairingCode",
  DEMO_PAIRING_EXPIRES: "demoPairingExpires",
  DEMO_MAX_DEVICES: "demoMaxDevices",
} as const satisfies Record<string, keyof StoredSettings>;

export type EditableKey = keyof typeof EDITABLE;
export const EDITABLE_KEYS = Object.keys(EDITABLE) as EditableKey[];

/** Where a setting's value comes from. */
export type Origin = "env" | "file" | "default";

export type Env = Record<string, string | undefined>;

export interface ResolvedConfig {
  vaultRoot: string;
  secretsDir: string;
  port: number;
  sourcesDir: string | undefined;
  /** ADMIN_UI: whether the admin web UI is on (/admin). Env only, off by default. */
  adminUi: boolean;
  /** Each editable setting's value ("" when unset) and where it comes from. */
  values: Record<EditableKey, string>;
  origins: Record<EditableKey, Origin>;
  publicUrl: string | undefined;
  trustProxy: string | undefined;
  corsOrigin: string | undefined;
  authToken: string;
  demoPairing: DemoPairing | null;
  /** The sources served, in order, the VAULT_ROOT source among them (primary). */
  sources: Source[];
  /**
   * The source list as the admin UI saves it: every entry with its id, the
   * VAULT_ROOT entry included, and entries not served now (an unknown type,
   * a missing folder) kept in their place.
   */
  sourceList: SourceEntry[];
  /**
   * Each configured source's 1.2 name, with its id: for a folder source
   * its folder's name, served or not. Home and favourites from 1.2's
   * state.json are mapped with it (shared/source-paths.ts).
   */
  legacyNames: Record<string, string>;
  /** The ids of configured sources that can't be served now (a folder not there). */
  unavailable: string[];
  /** Whether the sources come from the settings file's list (else: the vault and every subfolder of SOURCES_DIR). */
  sourcesListed: boolean;
  /** What the log should say about the sources (overlaps, skipped entries). */
  warnings: string[];
  /** What the log should say besides the warnings. */
  notes: string[];
}

/** A setting is invalid: the message is the one the log gives at startup, and never contains a secret. */
export class ConfigError extends Error {}

const PUBLIC_URL_RE = /^https?:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/;
export const PUBLIC_URL_MESSAGE = "PUBLIC_URL must be the backend's URL as the app reaches it (e.g. https://viewer.example.com): it goes into pairing links";

/**
 * Whether a URL the pattern accepts also parses (`https://a:99999` doesn't):
 * the admin page compares origins with `new URL`, and one that can't be
 * parsed would refuse every form.
 */
function parsesAsUrl(value: string): boolean {
  try {
    return new URL(value).origin !== "null";
  } catch {
    return false;
  }
}

export const CORS_ORIGIN_MESSAGE = "CORS_ORIGIN must be one browser origin, e.g. http://localhost:8081 (scheme, host and port only; not *)";

/** Whether `value` is exactly one origin: scheme, host and optional port, nothing else. */
function isOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === value;
  } catch {
    return false;
  }
}

/** Whether an env var counts as set: non-empty once trimmed. */
export function envSet(env: Env, key: string): boolean {
  return (env[key] ?? "").trim() !== "";
}

/** Whether `p` is `dir` or inside it, by real paths; false if either can't be resolved. */
export function isWithin(p: string, dir: string): boolean {
  try {
    const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(p));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/** Whether a folder has any entries; false if it can't be read. */
export function hasEntries(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * TRUST_PROXY as Express takes it: a hop count ("1") as a number. As a
 * string Express reads "1" as the address 0.0.0.1, trusts no proxy, and
 * every client behind the proxy shares the proxy's address (and its rate
 * limits).
 */
export function expressTrustProxy(value: string): string | number {
  return /^\d+$/.test(value) ? Number(value) : value;
}

/** Public addresses no proxy setting should trust all of. */
const PUBLIC_PROBES = ["1.1.1.1", "8.8.8.8", "9.9.9.9", "2001:4860:4860::8888"];

/**
 * Throws ConfigError unless `value` is a valid Express "trust proxy"
 * setting. Refused: "true" (any X-Forwarded-For), and addresses or ranges
 * that trust public addresses wholesale (0.0.0.0/1,128.0.0.0/1 and the
 * like): either lets any client fake its address past the rate limits. A
 * single public proxy address is fine.
 */
function checkTrustProxy(value: string): void {
  const app = express();
  try {
    app.set("trust proxy", expressTrustProxy(value));
  } catch (err) {
    throw new ConfigError(`TRUST_PROXY is not valid (${(err as Error).message}): use the proxy's IP or CIDR, loopback, uniquelocal, or a hop count such as 1`);
  }
  if (typeof expressTrustProxy(value) === "number") return;
  const trusts = app.get("trust proxy fn") as (addr: string, i: number) => boolean;
  if (PUBLIC_PROBES.filter((addr) => trusts(addr, 0)).length >= 2) {
    throw new ConfigError("TRUST_PROXY trusts any address, so any client could fake its own: use the proxy's IP or CIDR, loopback, uniquelocal, or a hop count such as 1");
  }
}

/**
 * The configuration from `env` and the settings `file`. Throws ConfigError
 * for an invalid value, with today's startup messages.
 */
export function resolveConfig(env: Env, file: SettingsFile): ResolvedConfig {
  // No default: a default pointing at the live vault meant a bare
  // `npm run dev` served (and POST /file/checkbox wrote to) the real vault.
  const vaultRoot = (env.VAULT_ROOT ?? "").trim();
  if (!vaultRoot) {
    throw new ConfigError("VAULT_ROOT is not set: point it at the vault to serve (docker-compose.yml sets /vault; for local work use `npm run dev:test`, the fixture vault)");
  }
  const secretsDir = path.resolve(env.SECRETS_DIR ?? "secrets");
  const port = Number(env.PORT ?? 3000);
  const adminRaw = (env.ADMIN_UI ?? "").trim().toLowerCase();
  if (!["", "on", "off", "true", "false", "1", "0", "yes", "no"].includes(adminRaw)) throw new ConfigError("ADMIN_UI must be on or off (default off)");
  const adminUi = ["on", "true", "1", "yes"].includes(adminRaw);

  const values = {} as Record<EditableKey, string>;
  const origins = {} as Record<EditableKey, Origin>;
  for (const key of EDITABLE_KEYS) {
    if (envSet(env, key)) {
      // AUTH_TOKEN as given, as before; the others trimmed.
      values[key] = key === "AUTH_TOKEN" ? env[key]! : env[key]!.trim();
      origins[key] = "env";
    } else if ((file.settings[EDITABLE[key]] ?? "").trim() !== "") {
      values[key] = file.settings[EDITABLE[key]]!.trim();
      origins[key] = "file";
    } else {
      values[key] = "";
      origins[key] = "default";
    }
  }

  // The demo server's reusable pairing code. Off unless both are set; set
  // but invalid is refused. The messages never contain the code.
  let demoPairing: DemoPairing | null;
  try {
    demoPairing = parseDemoPairing(values);
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }

  // Pairing links name this backend. Not needed to start: until it's set,
  // no pairing code can be made (the admin UI and the CLI refuse).
  const publicUrl = values.PUBLIC_URL || undefined;
  if (publicUrl !== undefined && !(PUBLIC_URL_RE.test(publicUrl) && parsesAsUrl(publicUrl))) throw new ConfigError(PUBLIC_URL_MESSAGE);
  const trustProxy = values.TRUST_PROXY || undefined;
  if (trustProxy !== undefined) checkTrustProxy(trustProxy);
  const corsOrigin = values.CORS_ORIGIN || undefined;
  const corsWarnings: string[] = [];
  if (corsOrigin !== undefined && !isOrigin(corsOrigin)) {
    // From the admin page: refused. From .env, where it always worked: a
    // warning, so an existing install still starts.
    if (origins.CORS_ORIGIN === "file") throw new ConfigError(CORS_ORIGIN_MESSAGE);
    corsWarnings.push(`${CORS_ORIGIN_MESSAGE} (set in .env; used as it is)`);
  }

  const sourcesDir = (env.SOURCES_DIR ?? "").trim() || undefined;
  const warnings: string[] = [...corsWarnings];
  const notes: string[] = [];
  const sourcesListed = file.sources !== undefined;
  const { sources, sourceList, legacyNames, unavailable } = resolveSources(env, file, { vaultRoot, sourcesDir }, warnings, notes);

  if (sourcesDir && isWithin(sourcesDir, vaultRoot)) {
    warnings.push(`sources: SOURCES_DIR ${sourcesDir} is inside the vault ${vaultRoot}: its notes are indexed twice`);
  }
  // Every start says which id is which: an env-only install derives ids
  // from folder names and order, so a renumbering shows up here.
  notes.push(`sources: ${sources.map((s) => `${s.id}=${s.root}${s.primary ? " (main)" : ""}`).join(", ")}`);
  for (const s of sources) {
    if (s.primary) continue;
    if (isWithin(s.root, vaultRoot) || isWithin(vaultRoot, s.root)) {
      warnings.push(`sources: the source ${s.root} and the vault ${vaultRoot} overlap: notes in both are indexed twice`);
    }
    if (!hasEntries(s.root)) warnings.push(`sources: the source ${s.root} is empty: the health check ignores it being empty until the server restarts with entries in it`);
  }

  return {
    vaultRoot,
    secretsDir,
    port,
    sourcesDir,
    adminUi,
    values,
    origins,
    publicUrl,
    trustProxy,
    corsOrigin,
    authToken: values.AUTH_TOKEN,
    demoPairing,
    sources,
    sourceList,
    legacyNames,
    unavailable,
    sourcesListed,
    warnings,
    notes,
  };
}

/**
 * The VAULT_ROOT source's name, and its id when it is first created:
 * VAULT_NAME, else the folder's own name. In Docker the folder is /vault,
 * so "vault". A folder name the rules refuse (".notes") gives "vault".
 */
function vaultName(env: Env, vaultRoot: string): string {
  const set = (env.VAULT_NAME ?? "").trim();
  if (set !== "") {
    const problem = sourceNameProblem(set);
    if (problem !== null) throw new ConfigError(`VAULT_NAME: ${problem}`);
    return set;
  }
  const base = path.basename(path.resolve(vaultRoot));
  return sourceNameProblem(base) === null ? base : "vault";
}

/**
 * The sources, from the settings file's list when it has one, else the
 * vault and every subfolder of SOURCES_DIR (sorted by name). Without a
 * list, ids and names derive from the folder names, numbered in order
 * ("vault", "vault-2"; names "vault", "vault 2"), on every start. A saved
 * list has its ids written out, so they stay as they are; an entry saved
 * without one gets its id derived from its name. The VAULT_ROOT source is
 * always served: a list without it gets it first.
 */
function resolveSources(
  env: Env,
  file: SettingsFile,
  sourceEnv: SourceEnv,
  warnings: string[],
  notes: string[],
): { sources: Source[]; sourceList: SourceEntry[]; legacyNames: Record<string, string>; unavailable: string[] } {
  const mainName = vaultName(env, sourceEnv.vaultRoot);
  let list: SourceEntry[];
  // Without a list, the folders as found, unchecked, as in 1.2: a link to a
  // folder outside SOURCES_DIR (a host install) keeps working.
  const found = new Map<SourceEntry, FolderConfig>();
  if (file.sources === undefined) {
    // A folder name that can't be an id (too long, a trailing space, a
    // control character) is skipped: a saved list couldn't hold it.
    const folders = sourcesDirFolders(sourceEnv.sourcesDir, (m) => warnings.push(m)).filter((f) => {
      const problem = sourceNameProblem(f.folder);
      if (problem !== null) warnings.push(`sources: skipped ${f.root}: ${problem}`);
      return problem === null;
    });
    // A mount that appears after startup (a slow NFS share) is missed
    // until the next restart or save: say so rather than nothing.
    if (sourceEnv.sourcesDir && folders.length === 0) notes.push(`sources: no sources found in ${sourceEnv.sourcesDir}`);
    const bases = [mainName, ...folders.map((f) => f.folder)];
    const ids = numbered(bases, "-");
    const names = numbered(bases, " ");
    list = [{ id: ids[0], name: names[0], type: "folder", vault: true }];
    folders.forEach((f, i) => {
      // Numbering can take a name near the limit past it.
      const problem = sourceNameProblem(ids[i + 1], "id") ?? sourceNameProblem(names[i + 1]);
      if (problem !== null) {
        warnings.push(`sources: skipped ${f.root}: ${problem}`);
        return;
      }
      const entry: SourceEntry = { id: ids[i + 1], name: names[i + 1], type: "folder", folder: f.folder };
      found.set(entry, { root: f.root, vault: false, folder: f.folder });
      list.push(entry);
    });
  } else {
    for (const entry of file.sources) {
      if (entry.id !== undefined) {
        const problem = sourceNameProblem(entry.id, "id");
        if (problem !== null) throw new ConfigError(`sources: "${entry.id}": ${problem}`);
      }
      if (entry.name !== undefined) {
        const problem = sourceNameProblem(entry.name);
        if (problem !== null) throw new ConfigError(`sources: "${entry.name}": ${problem}`);
      }
    }
    const explicit = file.sources.filter((e) => e.id !== undefined).map((e) => e.id!);
    const dup = explicit.find((id, i) => explicit.indexOf(id) !== i);
    if (dup !== undefined) throw new ConfigError(`sources: the id "${dup}" is used twice`);
    if (file.sources.filter((e) => e.vault === true).length > 1) throw new ConfigError('sources: only one source can be the vault ("vault": true)');
    // Entries saved without an id (before ids existed) get one from their name, once.
    const missing = file.sources.filter((e) => e.id === undefined);
    const derived = numbered(missing.map((e) => e.name ?? (typeof e.folder === "string" ? e.folder : e.type)), "-", explicit);
    list = file.sources.map((e) => (e.id === undefined ? { ...e, id: derived[missing.indexOf(e)] } : e));
    for (const e of list) {
      const problem = sourceNameProblem(e.id!, "id");
      if (problem !== null) throw new ConfigError(`sources: "${e.id}": ${problem}`);
    }
    if (!list.some((e) => e.vault === true && e.type === "folder")) {
      // Compose says to serve VAULT_ROOT, and the environment wins.
      const id = numbered([mainName], "-", list.map((e) => e.id!))[0];
      list = [{ id, name: mainName, type: "folder", vault: true }, ...list];
    }
  }

  const unavailable: string[] = [];
  const served: { id: string; name: string; type: string; instance: SourceInstance; primary: boolean }[] = [];
  for (const entry of list) {
    const id = entry.id!;
    const type = SOURCE_TYPES[entry.type];
    if (type === undefined) {
      warnings.push(`sources: skipped "${id}": this server doesn't know the source type "${entry.type}"`);
      continue;
    }
    let config: unknown;
    try {
      config = found.get(entry) ?? type.parseConfig(entry, sourceEnv);
    } catch (err) {
      if (err instanceof ConfigError) throw new ConfigError(`sources: "${id}": ${err.message}`);
      // A folder that isn't there (yet) is skipped, not fatal: a server
      // that exits here would crash-loop on a slow mount.
      if (err instanceof SourceUnavailable) {
        unavailable.push(id);
        warnings.push(`sources: skipped "${id}": ${err.message}`);
        continue;
      }
      throw err;
    }
    served.push({ id, name: entry.name ?? id, type: entry.type, instance: type.open(id, config), primary: entry.vault === true });
  }
  // Shown names are unique: a later one of the same name gets a number.
  const names = numbered(served.map((s) => s.name), " ");
  const sources: Source[] = served.map((s, i) => ({
    id: s.id,
    name: names[i],
    type: s.type,
    root: s.instance.root,
    readOnly: s.instance.readOnly,
    primary: s.primary,
    describe: () => s.instance.describe(),
  }));
  const legacyNames: Record<string, string> = {};
  for (const e of list) if (e.type === "folder" && e.vault !== true && typeof e.folder === "string") legacyNames[e.folder] = e.id!;
  return { sources, sourceList: list, legacyNames, unavailable };
}
