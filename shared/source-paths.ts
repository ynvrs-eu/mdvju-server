/**
 * Paths across sources. A server serves one or more sources, each with a
 * stable id. Stored paths (home and favourites in the server's
 * state2.json, the app's caches once migrated) are canonical:
 * "<id>/<path in the source>", whatever the number of sources. The API
 * names a path without the id while there is one source, and with it from
 * two on.
 *
 * Paths from before sources had ids (any 1.2 server, or an app that talked
 * to one) are API paths of that time: a path whose first segment named an
 * extra source was in that source, and every other path was in the vault.
 * legacyToSourcePath is that rule, the same on the server and in the app.
 *
 * Plain TypeScript, importing only from shared/ (see shared/fences.ts).
 */

import { normalizeVaultPath } from "./vault-path-rules";

export interface LegacyLayout {
  /** The id of the source from VAULT_ROOT: where every path that names no other source belongs. */
  primary: string;
  /**
   * The 1.2 name of every other source configured now, served or not, with
   * its id: a folder source's 1.2 name is its folder's name. The id may
   * differ (numbered: a folder "vault" has the id "vault-2").
   */
  names: Readonly<Record<string, string>>;
}

/**
 * A path stored before sources had ids, as a canonical path. Exactly
 * 1.2.0's locate: a path whose first segment was an extra source's name
 * was in that source, normalized ("/Work//A.md" is "Work/A.md"); every
 * other path was in the vault, as it was given. The source's 1.2 name is
 * replaced by its id now.
 */
export function legacyToSourcePath(p: string, layout: LegacyLayout): string {
  const normalized = normalizeVaultPath(p);
  if (normalized !== null) {
    const first = normalized.split("/", 1)[0];
    if (Object.prototype.hasOwnProperty.call(layout.names, first)) return `${layout.names[first]}/${normalized.slice(first.length + 1)}`;
  }
  return `${layout.primary}/${p}`;
}

/** A canonical path's source id and the path inside that source. A path with no "/" is a whole source. */
export function splitSourcePath(p: string): { id: string; rel: string } {
  const at = p.indexOf("/");
  return at === -1 ? { id: p, rel: "" } : { id: p.slice(0, at), rel: p.slice(at + 1) };
}
