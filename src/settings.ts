import * as fs from "fs";
import * as path from "path";
import { writeFileAtomic } from "./atomic-write";
import { createFileLock } from "./file-lock";

/**
 * The settings saved from the admin UI: `<SECRETS_DIR>/settings.json`
 * (0600), beside devices.json. It holds the shared AUTH_TOKEN when that's
 * set from the UI, so it belongs with the secrets. Written atomically
 * under its own lock file (`settings.json.lock`, file-lock.ts).
 *
 * The environment wins over every value here when it is set (non-empty):
 * config.ts resolveConfig.
 */

/**
 * One note source in the saved list. `type` says what kind of source it is;
 * "folder" (a subfolder of SOURCES_DIR) is the only kind so far. An entry of
 * another type is kept in the file as it is, and skipped with a warning
 * by a server that doesn't know it.
 */
export interface SourceEntry {
  type: string;
  /** The top-level folder name the app shows. */
  name: string;
  /** For "folder": a subfolder name of SOURCES_DIR (one level). */
  folder?: string;
  [other: string]: unknown;
}

/** The editable settings, by their env var's meaning; every one optional. */
export interface StoredSettings {
  publicUrl?: string;
  trustProxy?: string;
  corsOrigin?: string;
  authToken?: string;
  demoPairingCode?: string;
  demoPairingExpires?: string;
  demoMaxDevices?: string;
}

export interface SettingsFile {
  version: 1;
  settings: StoredSettings;
  /**
   * The note sources. Missing (every install before the admin UI): every
   * subfolder of SOURCES_DIR is a source named after itself. The first
   * save from the UI writes the explicit list.
   */
  sources?: SourceEntry[];
}

/** The settings file is unreadable or malformed: nothing is written over it. */
export class SettingsFileError extends Error {}

export class SettingsBusy extends Error {
  constructor(file: string) {
    super(`${file} is being written by another process; try again`);
  }
}

const SETTING_KEYS: (keyof StoredSettings)[] = ["publicUrl", "trustProxy", "corsOrigin", "authToken", "demoPairingCode", "demoPairingExpires", "demoMaxDevices"];

export function emptySettings(): SettingsFile {
  return { version: 1, settings: {} };
}

/** Parses the file's text; throws SettingsFileError with a message that never contains a value. */
export function parseSettings(text: string, file: string): SettingsFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SettingsFileError(`${file} is not valid JSON; fix or remove it`);
  }
  const d = data as Partial<SettingsFile> | null;
  if (d === null || typeof d !== "object" || d.version !== 1 || typeof d.settings !== "object" || d.settings === null || Array.isArray(d.settings)) {
    throw new SettingsFileError(`${file} has an unexpected shape; fix or remove it`);
  }
  for (const key of Object.keys(d.settings)) {
    const value = (d.settings as Record<string, unknown>)[key];
    if (!SETTING_KEYS.includes(key as keyof StoredSettings) || typeof value !== "string") {
      throw new SettingsFileError(`${file}: unknown setting or not a string: ${key}`);
    }
  }
  if (d.sources !== undefined) {
    if (!Array.isArray(d.sources) || d.sources.some((s) => s === null || typeof s !== "object" || typeof s.type !== "string" || typeof s.name !== "string")) {
      throw new SettingsFileError(`${file}: "sources" must be a list of { type, name, ... }`);
    }
  }
  return d as SettingsFile;
}

export type SettingsStore = ReturnType<typeof openSettingsStore>;

export function openSettingsStore(secretsDir: string) {
  const file = path.join(secretsDir, "settings.json");
  const lock = createFileLock(`${file}.lock`, () => new SettingsBusy(file));

  /** The file as it is now: missing = empty settings; unreadable or malformed throws SettingsFileError. */
  function read(): SettingsFile {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptySettings();
      throw new SettingsFileError(`${file} can't be read: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
    }
    return parseSettings(text, file);
  }

  return {
    file,
    read,

    /**
     * Read, change, write atomically under the lock. `change` gets a copy
     * and returns the new contents plus anything to hand back; it may throw
     * to cancel, and nothing is written then.
     */
    update<T>(change: (data: SettingsFile) => { data: SettingsFile; result: T }): Promise<T> {
      return lock.withLock(() => {
        const { data, result } = change(structuredClone(read()));
        const isNew = !fs.existsSync(file);
        if (!lock.holdsLock()) throw new SettingsBusy(file);
        writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
        if (isNew) fs.chmodSync(file, 0o600);
        return result;
      });
    },
  };
}
