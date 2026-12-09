import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "crypto";

/**
 * The admin password's hash: Node's built-in scrypt (no native
 * dependency), N=2^15, r=8, p=1, a 16-byte salt and a 32-byte key. That's
 * about 32 MB and 50-100 ms per check. The parameters are stored with the
 * hash, `scrypt$N$r$p$salt$key` (base64url), so they can be raised later.
 */

export const PASSWORD_MIN = 12;
/** Bounds the hashing cost of a submitted password. */
export const PASSWORD_MAX = 256;

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_BYTES = 32;
const MAXMEM = 64 * 1024 * 1024;

/**
 * At most 2 hashes at a time, and 32 waiting: each takes about 32 MB, so
 * a burst of sign-ins could otherwise use more memory than the container
 * has. Past that the caller gets HashBusy (the page answers 503).
 */
const HASH_CONCURRENCY = 2;
const HASH_QUEUE_MAX = 32;
let running = 0;
const waiting: (() => void)[] = [];

export class HashBusy extends Error {
  constructor() {
    super("too many password checks at once; try again in a moment");
  }
}

async function derive(password: string, salt: Buffer, n: number, r: number, p: number, length: number): Promise<Buffer> {
  if (running >= HASH_CONCURRENCY) {
    if (waiting.length >= HASH_QUEUE_MAX) throw new HashBusy();
    // Woken with the slot of the hash that finished (no new count).
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    const options: ScryptOptions = { N: n, r, p, maxmem: MAXMEM };
    return await new Promise((resolve, reject) => scrypt(password.normalize("NFC"), salt, length, options, (err, key) => (err ? reject(err) : resolve(key))));
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** Why a new password can't be used, or null. Length only, no composition rules. */
export function passwordProblem(password: string): string | null {
  const length = Array.from(password).length;
  if (length < PASSWORD_MIN) return `The password must be at least ${PASSWORD_MIN} characters.`;
  if (length > PASSWORD_MAX) return `The password may be at most ${PASSWORD_MAX} characters.`;
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P, KEY_BYTES);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** Whether `password` matches `stored`, compared in constant time. False for a malformed hash or an over-long password. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (Array.from(password).length > PASSWORD_MAX) return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (![n, r, p].every(Number.isSafeInteger) || salt.length === 0 || expected.length === 0) return false;
  let key: Buffer;
  try {
    key = await derive(password, salt, n, r, p, expected.length);
  } catch (err) {
    if (err instanceof HashBusy) throw err;
    return false;
  }
  return timingSafeEqual(key, expected);
}
