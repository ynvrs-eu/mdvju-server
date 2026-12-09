/**
 * Wrong admin passwords and setup codes.
 *
 * - Per client: 10 in 15 minutes, then 429 with Retry-After (the shape of
 *   the /pair limiter, seeing client IPs through the same TRUST_PROXY). An
 *   IPv6 client is counted by its /64, which one host usually has whole.
 * - Across all clients: once there were 100 in the last hour, a client
 *   with a wrong attempt of its own in that hour is refused until the hour
 *   has passed, so rotating addresses buys one guess per address an hour.
 *   A client without one still gets through: outsiders can't lock the
 *   owner out just by failing a lot.
 * - The check and the count are one synchronous step (attempt), taken
 *   after the request body is in, so requests held open with slow bodies
 *   can't all pass the check before any is counted. A right answer is
 *   forgiven afterwards.
 * - A password change (the UI, or scripts/admin-password.sh) resets it.
 *
 * In memory: a restart forgets it. At most CLIENTS_MAX clients are kept.
 */

export const LOGIN_FAILURES_PER_IP = 10;
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
export const LOGIN_FAILURES_GLOBAL = 100;
export const LOGIN_GLOBAL_WINDOW_MS = 60 * 60_000;
const CLIENTS_MAX = 10_000;

/** The key a client is counted under: an IPv4 address (also when IPv4-mapped), or an IPv6 address's /64. */
export function clientKey(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("%")[0].toLowerCase().split("::");
  const left = head === "" ? [] : head.split(":");
  const right = ip.includes("::") ? (tail === "" ? [] : tail.split(":")) : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export type LoginLimiter = ReturnType<typeof createLoginLimiter>;

export function createLoginLimiter(now: () => number = Date.now, warn: (line: string) => void = console.warn) {
  /** Each client's wrong attempts in the last hour, oldest first. */
  let clients = new Map<string, number[]>();
  let global: number[] = [];
  let globalWarned = false;

  const within = (list: number[], window: number) => list.filter((at) => now() - at < window);

  function prune(): void {
    if (clients.size <= CLIENTS_MAX) return;
    for (const [key, list] of clients) if (within(list, LOGIN_GLOBAL_WINDOW_MS).length === 0) clients.delete(key);
    // Still too many: drop the earliest added.
    for (const key of clients.keys()) {
      if (clients.size <= CLIENTS_MAX) break;
      clients.delete(key);
    }
  }

  return {
    /**
     * One attempt from `ip`: 0 if it may go ahead (and it's counted now, as
     * a failure until forgiven), else the seconds to wait (nothing counted).
     */
    attempt(ip: string): number {
      const key = clientKey(ip);
      const mine = within(clients.get(key) ?? [], LOGIN_GLOBAL_WINDOW_MS);
      global = within(global, LOGIN_GLOBAL_WINDOW_MS);
      const recent = within(mine, LOGIN_FAILURE_WINDOW_MS);
      if (recent.length >= LOGIN_FAILURES_PER_IP) {
        return Math.max(1, Math.ceil((recent[recent.length - LOGIN_FAILURES_PER_IP] + LOGIN_FAILURE_WINDOW_MS - now()) / 1000));
      }
      if (global.length >= LOGIN_FAILURES_GLOBAL && mine.length > 0) {
        return Math.max(1, Math.ceil((mine[mine.length - 1] + LOGIN_GLOBAL_WINDOW_MS - now()) / 1000));
      }
      if (global.length < LOGIN_FAILURES_GLOBAL) globalWarned = false;
      const t = now();
      clients.delete(key);
      clients.set(key, [...mine, t]);
      global.push(t);
      prune();
      if (global.length >= LOGIN_FAILURES_GLOBAL && !globalWarned) {
        globalWarned = true;
        warn(`admin: ${LOGIN_FAILURES_GLOBAL} failed logins in the last hour from all addresses: until the hour has passed, an address with a failed attempt of its own is refused`);
      }
      return 0;
    },

    /** Takes back this client's latest attempt: it was right, or never checked (server busy). */
    forgive(ip: string): void {
      const mine = clients.get(clientKey(ip));
      if (!mine || mine.length === 0) return;
      const at = mine.pop()!;
      const i = global.lastIndexOf(at);
      if (i !== -1) global.splice(i, 1);
    },

    /** Forgets everything: the password was changed. */
    reset(): void {
      clients = new Map();
      global = [];
      globalWarned = false;
    },

    /** How many clients are kept (tests). */
    get size(): number {
      return clients.size;
    },
  };
}
