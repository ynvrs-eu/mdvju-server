import express, { type NextFunction, type Request, type Response } from "express";
import type { AddressInfo } from "net";
import * as path from "path";
import { sweepStaleTempFiles } from "./atomic-write";
import { ConfigError, expressTrustProxy, resolveConfig, type Env, type ResolvedConfig } from "./config";
import { openRegistry, type DeviceRegistry } from "./devices";
import { createApp, createPairLimiter } from "./server";
import type { SourceInfo } from "../shared/api-types";
import { openSettingsStore, SettingsFileError, type SettingsFile, type SettingsStore } from "./settings";
import { migrateViewerStateDir, seedStoredState, unservedStateIds } from "./viewer-state";
import { devicesPages } from "./admin/devices-page";
import { sourcesPages } from "./admin/sources-page";
import { settingsPages } from "./admin/settings-page";
import { createAdminContext, createAdminRouter, type AdminRoutes } from "./admin/router";

/**
 * The running server: one long-lived outer Express app in front of the API
 * app (server.ts createApp), which is rebuilt from the settings on every
 * change and swapped in. Requests in flight finish on the old API app;
 * new ones go to the new one. So a settings change from the admin UI
 * applies without a restart.
 *
 * What must survive a swap is made here, once, and handed to every API
 * app: the device registry (in-memory last-seen times) and the /pair rate
 * limiter (wrong-code counts).
 */

export interface RuntimeOptions {
  /** Passed to createApp (tests: 0, so the index sees every change). */
  indexTtlMs?: number;
  /** The admin UI's clock (sessions, rate limits); tests move it. */
  now?: () => number;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

export interface Runtime {
  app: express.Express;
  /** The configuration in force. */
  config(): ResolvedConfig;
  settings: SettingsStore;
  devices: DeviceRegistry;
  /**
   * Changes the settings file and applies the result: `change` gets a copy
   * of the file and returns the new contents. The new configuration is
   * resolved before anything is written, so an invalid value throws
   * ConfigError and changes nothing; so does an API app that fails to
   * build. Otherwise the file is written and the API app swapped. Returns
   * the new configuration.
   */
  save(change: (file: SettingsFile) => SettingsFile): Promise<ResolvedConfig>;
  /** The sources served now, as GET /sources gives them (the admin page's list). */
  sourceInfos(): Promise<SourceInfo[]>;
}

export function createRuntime(env: Env, options: RuntimeOptions = {}): Runtime {
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;
  // Both throw (ConfigError, SettingsFileError) for main to report.
  const secretsDir = path.resolve(env.SECRETS_DIR ?? "secrets");
  const settings = openSettingsStore(secretsDir);
  let resolved = resolveConfig(env, settings.read());
  const devices = openRegistry(resolved.secretsDir);
  const pairLimiter = createPairLimiter();

  const build = (r: ResolvedConfig) =>
    createApp({
      vaultRoot: r.vaultRoot,
      sources: r.sources,
      legacyNames: r.legacyNames,
      log,
      authToken: r.authToken,
      secretsDir: r.secretsDir,
      publicUrl: r.publicUrl,
      trustProxy: r.trustProxy,
      corsOrigin: r.corsOrigin,
      demoPairing: r.demoPairing,
      devices,
      pairLimiter,
      requirePublicUrl: true,
      indexTtlMs: options.indexTtlMs,
    });

  let api = build(resolved);
  const app = express();
  app.disable("x-powered-by");
  const applyTrustProxy = (r: ResolvedConfig) => app.set("trust proxy", r.trustProxy === undefined ? false : expressTrustProxy(r.trustProxy));
  applyTrustProxy(resolved);

  const runtime: Runtime = {
    app,
    config: () => resolved,
    settings,
    devices,
    sourceInfos: () => (api.locals.sourceInfos as () => Promise<SourceInfo[]>)(),
    async save(change) {
      const { next, built } = await settings.update((file) => {
        const data = change(file);
        // Resolved and built before anything is written: if either
        // fails, the file keeps what's being served.
        const next = resolveConfig(env, data);
        const built = build(next);
        return { data, result: { next, built } };
      });
      api = built;
      applyTrustProxy(next);
      resolved = next;
      for (const w of next.warnings) warn(w);
      return next;
    },
  };

  // The admin UI, before the API app and outside it: its cookie never
  // reaches the API's auth, and a Bearer token never opens /admin. Off
  // (ADMIN_UI unset), /admin is a plain 404, not the API's 401.
  if (resolved.adminUi) {
    app.use("/admin", createAdminRouter(createAdminContext(runtime, env, { now: options.now, log, warn }), ADMIN_PAGES));
  } else {
    app.use("/admin", (_req: Request, res: Response) => {
      res.status(404).setHeader("Cache-Control", "no-store");
      res.json({ error: "not found" });
    });
  }
  app.use((req: Request, res: Response, next: NextFunction) => api(req, res, next));
  return runtime;
}

/** The signed-in admin pages, in menu order. */
const ADMIN_PAGES: AdminRoutes[] = [devicesPages, sourcesPages, settingsPages];

/** How long a stopping server waits for responses in flight (docker stop waits 10 s). */
const SHUTDOWN_GRACE_MS = 5_000;

/**
 * The viewer state at startup: the state folder moved to .mdvju/ (an old
 * name), state2.json made once from 1.2's state.json, and the sources that
 * home or favourites name but that aren't served now, listed once. Never
 * fatal: a server that exits here would crash-loop, and the vault itself
 * is still readable.
 */
export function prepareViewerState(config: ResolvedConfig, out: { log: (l: string) => void; warn: (l: string) => void; error: (l: string) => void }): void {
  try {
    const moved = migrateViewerStateDir(config.vaultRoot);
    // Both folders at once means the old one came back (a rollback, or a
    // device syncing it back): worth a warning.
    if (moved) (moved.includes(" both ") ? out.warn : out.log)(moved);
  } catch (err) {
    out.error(`viewer state: could not move the state folder to .mdvju/: ${(err as Error).message}`);
  }

  // Home and favourites: state2.json, made once from 1.2's state.json,
  // which is never written (viewer-state.ts readStoredState).
  // 1.2 paths are mapped by each configured source's 1.2 name, served or not.
  const layout = { primary: config.sources.find((s) => s.primary)!.id, names: config.legacyNames };
  try {
    const seeded = seedStoredState(config.vaultRoot, layout, config.unavailable);
    if (seeded) (seeded.includes("can't be read") || seeded.includes("waiting for") ? out.warn : out.log)(seeded);
  } catch (err) {
    out.error(`viewer state: could not write state2.json: ${(err as Error).message}`);
  }
  const unserved = unservedStateIds(config.vaultRoot, layout, config.sources.map((s) => s.id));
  if (unserved.length > 0) {
    out.log(`viewer state: home or favourites in sources not served now are kept and hidden: ${unserved.map((id) => `"${id}"`).join(", ")}`);
  }
}

/** The server's startup: `npm start`, the container's CMD. */
export function main(env: Env = process.env): void {
  let runtime: Runtime;
  try {
    runtime = createRuntime(env);
  } catch (err) {
    if (!(err instanceof ConfigError) && !(err instanceof SettingsFileError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
  const config = runtime.config();
  for (const line of config.notes) console.log(line);
  for (const line of config.warnings) console.warn(line);

  prepareViewerState(config, { log: console.log, warn: console.warn, error: console.error });

  // Checkbox writes can happen in any source, so a crash can leave a temp file in any of them.
  for (const root of config.sources.map((s) => s.root)) {
    const swept = sweepStaleTempFiles(root);
    if (swept.length > 0) console.log(`removed ${swept.length} stale temp file(s): ${swept.join(", ")}`);
  }

  const server = runtime.app.listen(config.port, () => {
    console.log(`mdvju backend listening on :${(server.address() as AddressInfo).port}, vault=${config.vaultRoot}`);
    console.log(`auth: device tokens (${runtime.devices.file})${config.authToken ? " and the shared AUTH_TOKEN (transition)" : " only"}`);
    if (config.demoPairing) {
      const until = new Date(config.demoPairing.expiresAt).toISOString();
      const state = Date.now() < config.demoPairing.expiresAt ? `on until ${until}` : `expired at ${until}, refused`;
      console.log(`demo pairing code: ${state}, at most ${config.demoPairing.maxDevices} demo devices`);
    }
    // Without a device or a token every API route answers 401: the
    // server never runs open, it just serves nothing yet.
    console.log(`admin UI: ${config.adminUi ? "on, at /admin" : "off (ADMIN_UI)"}`);
    if (!config.authToken && !config.demoPairing && runtime.devices.list().every((d) => d.revokedAt !== null)) {
      console.log(`no devices yet: pair one ${config.adminUi ? "at /admin or " : ""}with scripts/pair-device.sh`);
    }
    if (!config.publicUrl) console.warn("PUBLIC_URL is not set: no pairing code can be made until it is");
  });
  // Node as PID 1 (a container without init) ignores SIGTERM, so `docker
  // stop` waited 10 s and killed it. Now: no new
  // connections, the responses in flight finish (Node closes idle
  // keep-alive connections itself), then exit; after SHUTDOWN_GRACE_MS
  // exit anyway, within docker's 10 s. Writes are a temp
  // file renamed into place, so even that loses nothing. A second signal
  // kills at once (`once`).
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, shutdown);
}
