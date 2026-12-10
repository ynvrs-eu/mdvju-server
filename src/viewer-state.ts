import * as fs from "fs";
import * as path from "path";
import type { ViewerState } from "../shared/api-types";
import { parseViewerState } from "../shared/viewer-state";
import { legacyToSourcePath, splitSourcePath, type LegacyLayout } from "../shared/source-paths";
import { writeFileAtomic } from "./atomic-write";

/**
 * Home page + favourites, shared across every install that talks to this
 * backend. Lives in the vault itself as a hidden file, so it
 * rides along with the vault's own sync/backup -- and the dot-prefixed
 * folder keeps it out of /search, /recent and wikilink resolution.
 */

export const VIEWER_STATE_DIR = ".mdvju";
/** The folder's name before the mdvju rename. */
export const OLD_VIEWER_STATE_DIR = ".obsidian-mobile-viewer";
/** Home and favourites as 1.2 servers keep them: read, never written. */
const VIEWER_STATE_PATH = path.join(VIEWER_STATE_DIR, "state.json");
/** Home and favourites as this server keeps them (readStoredState). */
export const VIEWER_STATE2_PATH = path.join(VIEWER_STATE_DIR, "state2.json");

/** The modification time of `<dir>/state.json` in ms, or -Infinity if there is none. */
function stateMtime(dir: string): number {
  try {
    return fs.statSync(path.join(dir, "state.json")).mtimeMs;
  } catch {
    return -Infinity;
  }
}

/** `<dir>.bak`, or `<dir>.bak-<ms>` if that is taken: an earlier backup is never overwritten. */
function backupName(dir: string, now: number): string {
  return fs.existsSync(`${dir}.bak`) ? `${dir}.bak-${now}` : `${dir}.bak`;
}

/**
 * Moves the state folder from its old name to `.mdvju/`; the
 * server runs it once at startup. The vault syncs (Syncthing), so a device
 * that was offline during the move can sync the old folder back, and both
 * can exist. The rule:
 *
 * - Only the old folder: it's renamed to `.mdvju`.
 * - Only `.mdvju` (or neither): nothing to do.
 * - Both: the folder whose `state.json` is newer wins (a missing one counts
 *   as oldest; a tie keeps `.mdvju`). The loser is renamed to `<name>.bak`
 *   (`<name>.bak-<ms>` if a `.bak` is there already), so nothing is merged
 *   or deleted. If the old folder won, it then becomes `.mdvju`.
 *
 * "Newer" relies on two things: Syncthing keeps file mtimes when it syncs,
 * and only this backend writes `state.json`. It runs only at
 * startup: an old folder that comes back later stays until the next start,
 * and that start logs it as a warning (MR2).
 *
 * Returns a line saying what it did, for the log, or null if nothing.
 */
export function migrateViewerStateDir(vaultRoot: string, now: number = Date.now()): string | null {
  const oldDir = path.join(vaultRoot, OLD_VIEWER_STATE_DIR);
  const newDir = path.join(vaultRoot, VIEWER_STATE_DIR);
  if (!fs.existsSync(oldDir)) return null;
  if (!fs.existsSync(newDir)) {
    fs.renameSync(oldDir, newDir);
    return `viewer state: moved ${OLD_VIEWER_STATE_DIR}/ to ${VIEWER_STATE_DIR}/`;
  }
  if (stateMtime(oldDir) > stateMtime(newDir)) {
    const bak = backupName(newDir, now);
    fs.renameSync(newDir, bak);
    fs.renameSync(oldDir, newDir);
    return `viewer state: both ${OLD_VIEWER_STATE_DIR}/ and ${VIEWER_STATE_DIR}/ existed; the old one had the newer state.json, so it is now ${VIEWER_STATE_DIR}/ and the other is ${path.basename(bak)}/`;
  }
  const bak = backupName(oldDir, now);
  fs.renameSync(oldDir, bak);
  return `viewer state: both ${OLD_VIEWER_STATE_DIR}/ and ${VIEWER_STATE_DIR}/ existed; kept ${VIEWER_STATE_DIR}/ (newer state.json), the old one is now ${path.basename(bak)}/`;
}

/**
 * Reads 1.2's state.json, as 1.2 does -- empty defaults if it doesn't
 * exist (shared/viewer-state.ts parseViewerState, as the folder source
 * reads its copy). Throws if it exists but can't be parsed. Only ever read
 * (readStoredState, seedStoredState).
 */
export function readViewerState(vaultRoot: string): ViewerState {
  let raw: string | null;
  try {
    raw = fs.readFileSync(path.join(vaultRoot, VIEWER_STATE_PATH), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    raw = null;
  }
  return parseViewerState(raw);
}

/**
 * Home and favourites as this server stores them: `.mdvju/state2.json`,
 * every path canonical ("<source id>/<path in it>", shared/source-paths.ts)
 * whatever the number of sources, so adding or removing a source never
 * rewrites it. `state.json` is never written: a 1.2 server reading the
 * same vault (a downgrade, a second server, a synced copy) keeps its own
 * file, which goes stale but never breaks.
 *
 * Until state2.json exists, the state is state.json's, each path read
 * with legacyToSourcePath (1.2.0's rule). Throws if the file in use can't
 * be parsed: a read-modify-write on top of empty defaults would wipe every
 * favourite, so the write paths refuse instead.
 */
export function readStoredState(vaultRoot: string, layout: LegacyLayout): ViewerState {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(vaultRoot, VIEWER_STATE2_PATH), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return fromLegacy(readViewerState(vaultRoot), layout);
  }
  return parseViewerState(raw);
}

/** Writes state2.json, creating its hidden folder on first write. */
export function writeStoredState(vaultRoot: string, state: ViewerState): void {
  const full = path.join(vaultRoot, VIEWER_STATE2_PATH);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  writeFileAtomic(full, JSON.stringify(state, null, 2) + "\n");
}

function fromLegacy(state: ViewerState, layout: LegacyLayout): ViewerState {
  return {
    homePath: state.homePath === null ? null : legacyToSourcePath(state.homePath, layout),
    favourites: state.favourites.map((f) => legacyToSourcePath(f, layout)),
  };
}

/**
 * Makes state2.json from state.json, once: only while state2.json doesn't
 * exist and state.json does. state.json is only read. Once state2.json
 * exists, later changes to state.json (a 1.2 server still writing it) are
 * not taken over. A state.json that can't be parsed seeds nothing, and the
 * write paths keep refusing until it's fixed or removed. The server runs
 * it at startup. Returns a line for the log, or null if there was nothing
 * to do.
 */
export function seedStoredState(vaultRoot: string, layout: LegacyLayout): string | null {
  if (fs.existsSync(path.join(vaultRoot, VIEWER_STATE2_PATH)) || !fs.existsSync(path.join(vaultRoot, VIEWER_STATE_PATH))) return null;
  let legacy: ViewerState;
  try {
    legacy = readViewerState(vaultRoot);
  } catch {
    return `viewer state: ${VIEWER_STATE_PATH} can't be read, so home and favourites aren't copied to ${VIEWER_STATE2_PATH}; fix or remove it`;
  }
  writeStoredState(vaultRoot, fromLegacy(legacy, layout));
  return `viewer state: home and favourites copied from ${VIEWER_STATE_PATH} to ${VIEWER_STATE2_PATH} (${VIEWER_STATE_PATH} is left as it was, for 1.2 servers)`;
}

/**
 * The source ids that home or a favourite is stored under but that aren't
 * served now (a source removed, or its folder missing): those entries are
 * kept, and come back when the source does. For the startup log; [] when
 * the state can't be read.
 */
export function unservedStateIds(vaultRoot: string, layout: LegacyLayout): string[] {
  let state: ViewerState;
  try {
    state = readStoredState(vaultRoot, layout);
  } catch {
    return [];
  }
  const ids = [state.homePath, ...state.favourites].filter((p): p is string => p !== null).map((p) => splitSourcePath(p).id);
  return [...new Set(ids)].filter((id) => !layout.ids.includes(id));
}
