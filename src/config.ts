import express from "express";
import * as fs from "fs";
import * as path from "path";
import { parseDemoPairing, type DemoPairing } from "./devices";
import type { SettingsFile, StoredSettings } from "./settings";
import { folderSourceRoot, folderSources, sourceNameProblem, type Source } from "./sources";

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
  extraSources: Source[];
  /** Whether the sources come from the settings file's list (else: every subfolder of SOURCES_DIR). */
  sourcesListed: boolean;
  /** What the log should say about the sources (shadowing, overlaps, skipped entries). */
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
  let extraSources: Source[];
  const sourcesListed = file.sources !== undefined;
  if (file.sources === undefined) {
    // Every folder under SOURCES_DIR is a note source beside the vault.
    extraSources = folderSources(sourcesDir, (m) => warnings.push(m));
    // A mount that appears after startup (a slow NFS share) is missed
    // until the next restart or save: say so rather than nothing.
    if (sourcesDir && extraSources.length === 0) notes.push(`sources: no sources found in ${sourcesDir}`);
  } else {
    extraSources = [];
    const seen = new Set<string>();
    for (const entry of file.sources) {
      const problem = sourceNameProblem(entry.name);
      if (problem !== null) throw new ConfigError(`sources: "${entry.name}": ${problem}`);
      if (seen.has(entry.name)) throw new ConfigError(`sources: the name "${entry.name}" is used twice`);
      seen.add(entry.name);
      if (entry.type !== "folder") {
        warnings.push(`sources: skipped "${entry.name}": this server doesn't know the source type "${entry.type}"`);
        continue;
      }
      const found = folderSourceRoot(sourcesDir, entry.folder);
      // A folder that isn't there (yet) is skipped, not fatal: a server
      // that exits here would crash-loop on a slow mount.
      if ("problem" in found) {
        warnings.push(`sources: skipped "${entry.name}": ${found.problem}`);
        continue;
      }
      extraSources.push({ name: entry.name, root: found.root });
    }
  }

  if (sourcesDir && isWithin(sourcesDir, vaultRoot)) {
    warnings.push(`sources: SOURCES_DIR ${sourcesDir} is inside the vault ${vaultRoot}: its notes are indexed twice`);
  }
  if (extraSources.length > 0) {
    notes.push(`sources: default=${vaultRoot}, ${extraSources.map((s) => `${s.name}=${s.root}`).join(", ")}`);
    for (const s of extraSources) {
      if (fs.existsSync(path.join(vaultRoot, s.name))) warnings.push(`sources: the vault's own top-level "${s.name}" is hidden behind the source ${s.root}`);
      if (isWithin(s.root, vaultRoot) || isWithin(vaultRoot, s.root)) {
        warnings.push(`sources: the source ${s.root} and the vault ${vaultRoot} overlap: notes in both are indexed twice`);
      }
      if (!hasEntries(s.root)) warnings.push(`sources: the source ${s.root} is empty: the health check ignores it being empty until the server restarts with entries in it`);
    }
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
    extraSources,
    sourcesListed,
    warnings,
    notes,
  };
}
