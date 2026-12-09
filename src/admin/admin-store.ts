import { randomBytes, randomInt } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { writeFileAtomic } from "../atomic-write";
import { createFileLock } from "../file-lock";

/**
 * The admin password file, `<SECRETS_DIR>/admin.json` (0600): the
 * password's scrypt hash (password.ts) and a session epoch. Every password
 * change, from the UI or the CLI (scripts/admin-password.sh), bumps the
 * epoch, and the server drops every session made under an older one. The
 * server re-reads the file when its inode, size or mtime changed, as it
 * does devices.json, so a CLI reset applies on the next request.
 */

export interface AdminRecord {
  version: 1;
  hash: string;
  changedAt: string;
  sessionEpoch: number;
}

/** No password yet (setup), a password, or a file that can't be read (fail closed: no login and no setup). */
export type AdminState = { kind: "none" } | { kind: "set"; record: AdminRecord } | { kind: "broken" };

export class AdminBusy extends Error {
  constructor(file: string) {
    super(`${file} is being written by another process; try again`);
  }
}

function parse(text: string): AdminRecord | null {
  try {
    const d = JSON.parse(text) as Partial<AdminRecord> | null;
    if (d?.version !== 1 || typeof d.hash !== "string" || typeof d.changedAt !== "string" || !Number.isSafeInteger(d.sessionEpoch)) return null;
    return d as AdminRecord;
  } catch {
    return null;
  }
}

export type AdminStore = ReturnType<typeof openAdminStore>;

export function openAdminStore(secretsDir: string, now: () => number = Date.now) {
  const file = path.join(secretsDir, "admin.json");
  const lock = createFileLock(`${file}.lock`, () => new AdminBusy(file));
  let cache: { version: string; state: AdminState } = { version: "", state: { kind: "none" } };

  function state(): AdminState {
    let version = "missing";
    try {
      const st = fs.statSync(file);
      version = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") version = "error";
    }
    if (version !== cache.version || version === "error") {
      let next: AdminState = { kind: "none" };
      if (version === "error") next = { kind: "broken" };
      else if (version !== "missing") {
        let record: AdminRecord | null = null;
        try {
          record = parse(fs.readFileSync(file, "utf-8"));
        } catch {
          record = null;
        }
        next = record === null ? { kind: "broken" } : { kind: "set", record };
        if (record === null) console.error(`admin: ${file} is unreadable or malformed; reset the password with scripts/admin-password.sh`);
      }
      cache = { version, state: next };
    }
    return cache.state;
  }

  const recordFor = (hash: string, sessionEpoch: number): string =>
    JSON.stringify({ version: 1, hash, changedAt: new Date(now()).toISOString(), sessionEpoch } satisfies AdminRecord, null, 2) + "\n";

  return {
    file,
    state,

    /**
     * The first password (setup). Exclusive: the file is linked into place,
     * which fails if it exists, so of two setups at once exactly one wins.
     * Returns false if a password exists already.
     */
    create(hash: string): Promise<boolean> {
      return lock.withLock(() => {
        fs.mkdirSync(secretsDir, { recursive: true });
        const tmp = path.join(secretsDir, `.admin.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
        // A random first epoch: sessions from before a deleted admin.json
        // never match the new one.
        fs.writeFileSync(tmp, recordFor(hash, randomInt(1, 2 ** 31)), { mode: 0o600 });
        try {
          if (!lock.holdsLock()) throw new AdminBusy(file);
          fs.linkSync(tmp, file);
          return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw err;
        } finally {
          fs.rmSync(tmp, { force: true });
          state();
        }
      });
    },

    /**
     * Sets a new password, with or without one before (the UI's change, the
     * CLI's reset; a malformed file is replaced too: that's the recovery
     * path). Bumps the session epoch, so every session is dropped.
     */
    set(hash: string): Promise<void> {
      return lock.withLock(() => {
        const current = state();
        const epoch = current.kind === "set" ? current.record.sessionEpoch + 1 : randomInt(1, 2 ** 31);
        const isNew = !fs.existsSync(file);
        fs.mkdirSync(secretsDir, { recursive: true });
        if (!lock.holdsLock()) throw new AdminBusy(file);
        writeFileAtomic(file, recordFor(hash, epoch));
        if (isNew) fs.chmodSync(file, 0o600);
        state();
      });
    },
  };
}
