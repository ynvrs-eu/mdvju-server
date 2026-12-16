import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";

/**
 * A lock file next to a file that several writers change (the backend and
 * the host CLI): `<file>.lock`, made with O_EXCL. A writer waits for it,
 * without blocking the event loop, up to `lockTimeoutMs`, and one older than
 * LOCK_STALE_MS (its writer died) is removed, by one writer only
 * (breakStaleLock, R1). Readers don't take it: every writer replaces the
 * file by renaming, so a read sees the old or the new file, never half of one.
 *
 * Used by the device registry (devices.ts), the settings file (settings.ts)
 * and the admin password file (admin/admin-store.ts).
 */

/** How long a writer waits for the lock before it gives up (an error, nothing written). */
const LOCK_TIMEOUT_MS = 5_000;
/** A lock this old is from a writer that died mid-write: a write takes milliseconds. */
const LOCK_STALE_MS = 15_000;

export interface LockOptions {
  /** Called once per write that has to wait for another writer's lock (the CLI says so). */
  onLockWait?: () => void;
  lockTimeoutMs?: number;
  /** Tests only: runs after a lock was found stale, before it is broken (forces the R1 race). */
  beforeStaleBreak?: () => void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface FileLock {
  /**
   * Runs `fn` holding the lock file. Throws `busy()` if another writer
   * holds it too long. Taking the lock, `fn` and the release run without a
   * break, so two writes in one process never interleave either.
   */
  withLock<T>(fn: () => T): Promise<T>;
  /** Whether the lock file is still the one this writer made: not broken as stale and taken by another. Check it just before writing. */
  holdsLock(): boolean;
}

export function createFileLock(lockFile: string, busy: () => Error, options: LockOptions = {}): FileLock {
  /** What this writer put in the lock file while it holds the lock, else null. */
  let heldToken: string | null = null;

  function holdsLock(): boolean {
    try {
      return heldToken !== null && fs.readFileSync(lockFile, "utf-8") === heldToken;
    } catch {
      return false;
    }
  }

  /**
   * Breaks a lock found stale (its writer died), if it's still that lock.
   * Two writers can find the same lock stale at once; the
   * first breaks it and takes a new lock, and the second must not remove
   * that one. So the lock is moved aside under a name of this writer's
   * own (rename is atomic: only one writer gets it), and removed only if
   * it is the lock that was judged stale: the same inode and still stale
   * (a freed inode number is often reused at once, so the inode alone
   * isn't enough). A newer lock moved aside by mistake is linked back
   * (link never replaces a file). If that fails because a third writer took the lock meanwhile, the
   * first holder has lost it: it finds out before it writes (holdsLock)
   * and writes nothing.
   */
  function breakStaleLock(staleIno: number): void {
    const aside = `${lockFile}.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      fs.renameSync(lockFile, aside);
    } catch {
      return; // already broken or released by someone else
    }
    try {
      const moved = fs.statSync(aside);
      if (moved.ino === staleIno && Date.now() - moved.mtimeMs > LOCK_STALE_MS) {
        console.error(`removed a stale lock ${lockFile}`);
      } else {
        fs.linkSync(aside, lockFile);
      }
    } catch {
      // A new lock is in place already (EEXIST): leave it.
    } finally {
      fs.rmSync(aside, { force: true });
    }
  }

  async function withLock<T>(fn: () => T): Promise<T> {
    const deadline = Date.now() + (options.lockTimeoutMs ?? LOCK_TIMEOUT_MS);
    let waited = false;
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, "wx", 0o600);
        try {
          fs.writeSync(fd, token);
        } finally {
          fs.closeSync(fd);
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      let lock: fs.Stats;
      try {
        lock = fs.statSync(lockFile);
      } catch {
        continue; // released between the open and the stat
      }
      if (Date.now() - lock.mtimeMs > LOCK_STALE_MS) {
        options.beforeStaleBreak?.();
        breakStaleLock(lock.ino);
        continue;
      }
      if (Date.now() >= deadline) throw busy();
      if (!waited) {
        waited = true;
        options.onLockWait?.();
      }
      await sleep(10);
    }
    heldToken = token;
    try {
      return fn();
    } finally {
      // Only our own lock: one broken as stale may be another writer's now (RL1).
      if (holdsLock()) fs.rmSync(lockFile, { force: true });
      heldToken = null;
    }
  }

  return { withLock, holdsLock };
}
