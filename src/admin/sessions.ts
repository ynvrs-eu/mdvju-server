import { createHash, randomBytes, timingSafeEqual } from "crypto";

/**
 * Admin sessions, in memory only: a restart signs the admin out, which is
 * fine for a page used rarely. The cookie holds 32 random bytes; the map is
 * keyed by their SHA-256, so a heap dump doesn't hand out live cookies.
 * Idle timeout 30 minutes, absolute 12 hours, at most 10 sessions (the
 * oldest is dropped). Each session remembers the password file's epoch it
 * was made under (admin-store.ts); one from an older epoch is invalid.
 */

export const SESSION_IDLE_MS = 30 * 60_000;
export const SESSION_MAX_MS = 12 * 60 * 60_000;
export const SESSIONS_MAX = 10;

export interface Session {
  created: number;
  lastUsed: number;
  /** The per-session CSRF token every form carries. */
  csrf: string;
  epoch: number;
  /**
   * A page with a secret shown once (a new token, a pairing link): the
   * POST that made it stores it here and redirects, and GET /admin/shown
   * shows it and drops it, so a reload can't make another.
   */
  reveal?: { title: string; section: "devices" | "settings"; body: string };
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Constant-time string comparison (both sides hashed, so equal length). */
export function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || expected === "") return false;
  return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());
}

export type Sessions = ReturnType<typeof createSessions>;

export function createSessions(now: () => number = Date.now) {
  const sessions = new Map<string, Session>();

  return {
    /** A new session; returns the cookie value and the session. */
    create(epoch: number): { token: string; session: Session } {
      const token = randomBytes(32).toString("base64url");
      const t = now();
      const session: Session = { created: t, lastUsed: t, csrf: randomBytes(32).toString("base64url"), epoch };
      while (sessions.size >= SESSIONS_MAX) {
        let oldest: string | null = null;
        for (const [key, s] of sessions) if (oldest === null || s.created < sessions.get(oldest)!.created) oldest = key;
        sessions.delete(oldest!);
      }
      sessions.set(digest(token), session);
      return { token, session };
    },

    /** The live session for a cookie value under the current epoch, its last use updated; null (and dropped) if expired. */
    get(token: string | undefined, epoch: number): Session | null {
      if (!token) return null;
      const key = digest(token);
      const session = sessions.get(key);
      if (!session) return null;
      const t = now();
      if (session.epoch !== epoch || t - session.lastUsed > SESSION_IDLE_MS || t - session.created > SESSION_MAX_MS) {
        sessions.delete(key);
        return null;
      }
      session.lastUsed = t;
      return session;
    },

    destroy(token: string | undefined): void {
      if (token) sessions.delete(digest(token));
    },

    clear(): void {
      sessions.clear();
    },

    get size(): number {
      return sessions.size;
    },
  };
}
