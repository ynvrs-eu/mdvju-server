/**
 * Wrong admin passwords and setup codes: per client IP, 10 in 15 minutes,
 * then 429 with Retry-After (the shape of the /pair limiter, and it sees
 * client IPs through the same TRUST_PROXY). Across all IPs, 100 in an
 * hour, then every login is refused for the rest of that hour, so
 * rotating addresses doesn't help. The CLI reset (scripts/admin-password.sh)
 * still works then. In memory: a restart forgets it.
 */

export const LOGIN_FAILURES_PER_IP = 10;
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
export const LOGIN_FAILURES_GLOBAL = 100;
export const LOGIN_GLOBAL_WINDOW_MS = 60 * 60_000;

export type LoginLimiter = ReturnType<typeof createLoginLimiter>;

export function createLoginLimiter(now: () => number = Date.now, warn: (line: string) => void = console.warn) {
  const perIp = new Map<string, number[]>();
  let global: number[] = [];
  let globalWarned = false;

  const recent = (list: number[], window: number) => list.filter((at) => now() - at < window);
  const wait = (list: number[], max: number, window: number) =>
    list.length < max ? 0 : Math.max(1, Math.ceil((list[list.length - max] + window - now()) / 1000));

  return {
    /** Seconds until this IP may try again; 0 if it may now. */
    retryAfter(ip: string): number {
      const mine = recent(perIp.get(ip) ?? [], LOGIN_FAILURE_WINDOW_MS);
      if (mine.length > 0) perIp.set(ip, mine);
      else perIp.delete(ip);
      global = recent(global, LOGIN_GLOBAL_WINDOW_MS);
      if (global.length < LOGIN_FAILURES_GLOBAL) globalWarned = false;
      return Math.max(wait(mine, LOGIN_FAILURES_PER_IP, LOGIN_FAILURE_WINDOW_MS), wait(global, LOGIN_FAILURES_GLOBAL, LOGIN_GLOBAL_WINDOW_MS));
    },

    /**
     * Takes back the latest failure of this IP: an attempt is counted
     * before its password is checked (so concurrent attempts can't all get
     * past the limit), and forgiven once it turns out right.
     */
    forgive(ip: string): void {
      const mine = perIp.get(ip);
      if (!mine || mine.length === 0) return;
      const at = mine.pop()!;
      const i = global.lastIndexOf(at);
      if (i !== -1) global.splice(i, 1);
    },

    fail(ip: string): void {
      perIp.set(ip, [...recent(perIp.get(ip) ?? [], LOGIN_FAILURE_WINDOW_MS), now()]);
      global = [...recent(global, LOGIN_GLOBAL_WINDOW_MS), now()];
      if (global.length >= LOGIN_FAILURES_GLOBAL && !globalWarned) {
        globalWarned = true;
        warn(`admin: ${LOGIN_FAILURES_GLOBAL} failed logins in the last hour from all addresses: logins are refused for up to an hour (scripts/admin-password.sh still works)`);
      }
    },
  };
}
