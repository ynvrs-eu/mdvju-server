// runtime.save builds the new API app before it writes settings.json: an
// app that fails to build leaves the file and the app in force as they were.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "fs";
import { makeVault, type TestVault } from "./support";

const failing = vi.hoisted(() => ({ on: false }));
vi.mock("../src/server", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/server")>();
  return {
    ...real,
    createApp: (...args: Parameters<typeof real.createApp>) => {
      if (failing.on) throw new Error("EACCES: server-secret");
      return real.createApp(...args);
    },
  };
});

import { createRuntime } from "../src/runtime";

let v: TestVault;
beforeEach(() => {
  v = makeVault({ "Note.md": "# Note\n" });
});
afterEach(() => {
  failing.on = false;
  v.cleanup();
});

it("an API app that fails to build writes nothing and swaps nothing", async () => {
  const rt = createRuntime({ VAULT_ROOT: v.root, SECRETS_DIR: v.secrets }, { log: () => {}, warn: () => {} });
  const before = rt.config();
  failing.on = true;
  await expect(rt.save((f) => ({ ...f, settings: { corsOrigin: "http://localhost:8081" } }))).rejects.toThrow("EACCES");
  expect(fs.existsSync(rt.settings.file)).toBe(false);
  expect(rt.config()).toBe(before);
  failing.on = false;
  await rt.save((f) => ({ ...f, settings: { corsOrigin: "http://localhost:8081" } }));
  expect(rt.config().corsOrigin).toBe("http://localhost:8081");
});
