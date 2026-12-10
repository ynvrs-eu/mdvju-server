// A server with one source answers exactly as 1.2.0 did (the sources
// model, docs/install.md "Sources"): no prefix, no list of sources, the
// same bytes. Kept in CI for good: every later change to the one-source
// case shows up here.
//
// The answers in golden/one-source-1.2.0.json come from v1.2.0's own
// createApp over the same copy of the fixture vault. To make them again
// (only when REQUESTS changes): check out v1.2.0 in a separate worktree,
// run `npm ci` there, copy this file and test/golden/ into its test/, and
// run `GOLDEN_WRITE=1 npx vitest run test/one-source-golden.test.ts` there;
// then copy the JSON back. The file imports nothing that 1.2.0 doesn't have.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createApp } from "../src/server";

const TOKEN = "golden-token";
const FIXTURE = path.resolve(__dirname, "fixture-vault");
const GOLDEN = path.resolve(__dirname, "golden/one-source-1.2.0.json");

let base: string;
let app: ReturnType<typeof createApp>;

/** Every entry under `dir` (dot entries skipped), relative, sorted. */
function walk(dir: string, rel = ""): { files: string[]; folders: string[] } {
  const files: string[] = [];
  const folders: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".")) continue;
    const p = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) {
      folders.push(p);
      const inner = walk(dir, p);
      files.push(...inner.files);
      folders.push(...inner.folders);
    } else files.push(p);
  }
  return { files, folders };
}

const { files, folders } = walk(FIXTURE);
const notes = files.filter((f) => f.endsWith(".md"));

/** The requests, each answered by status and body text. */
const REQUESTS: { url: string; query?: Record<string, string> }[] = [
  { url: "/tree" },
  { url: "/tree", query: { path: "" } },
  ...folders.map((p) => ({ url: "/tree", query: { path: p } })),
  { url: "/tree", query: { path: "Nowhere" } },
  { url: "/tree", query: { path: "../x" } },
  { url: "/paths" },
  { url: "/search" },
  ...["", "a", "home", "md", "Projects/", "plan", "deep note", "zzz"].map((q) => ({ url: "/search", query: { q } })),
  { url: "/recent" },
  { url: "/recent", query: { cursor: "not-a-cursor" } },
  ...notes.flatMap((n) => [
    { url: "/resolve", query: { link: path.basename(n, ".md") } },
    { url: "/resolve", query: { link: n.replace(/\.md$/, "") } },
  ]),
  ...["Missing", "#Heading", "Target Note#Section", "Target Note|shown", "projects/alpha/alpha plan", "Alpha/Alpha Plan", "Nowhere/Home"].map((link) => ({ url: "/resolve", query: { link } })),
  { url: "/resolve", query: { link: "Target Note", note: "Home.md" } },
  { url: "/resolve", query: { link: "Target Note", note: "../x.md" } },
  ...files.filter((f) => !f.endsWith(".md")).map((f) => ({ url: "/resolve-embed", query: { link: path.basename(f) } })),
  { url: "/resolve-embed", query: { link: "image.png", from: "Home.md" } },
  { url: "/resolve-embed", query: { link: "Missing.png" } },
  { url: "/state" },
  ...notes.map((n) => ({ url: "/file", query: { path: n } })),
  { url: "/file", query: { path: "Missing.md" } },
  { url: "/file", query: { path: "../x.md" } },
  { url: "/file", query: { path: "Attachments/image.png" } },
];

const key = (r: { url: string; query?: Record<string, string> }) => `${r.url}?${new URLSearchParams(r.query ?? {}).toString()}`;

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "omv-golden-"));
  const vault = path.join(base, "vault");
  fs.cpSync(FIXTURE, vault, { recursive: true });
  fs.mkdirSync(path.join(base, "secrets"));
  // Fixed modification times, so /recent and its cursors don't depend on the checkout.
  files.forEach((f, i) => {
    const t = new Date(Date.UTC(2026, 0, 1) + i * 60_000);
    fs.utimesSync(path.join(vault, f), t, t);
  });
  app = createApp({ vaultRoot: vault, secretsDir: path.join(base, "secrets"), authToken: TOKEN, indexTtlMs: 0 });
});

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

async function answer(r: { url: string; query?: Record<string, string> }): Promise<{ status: number; body: string }> {
  const res = await request(app).get(r.url).query(r.query ?? {}).set("Authorization", `Bearer ${TOKEN}`);
  return { status: res.status, body: res.text };
}

/** Every /recent page, following nextCursor. */
async function recentPages(): Promise<{ status: number; body: string }[]> {
  const pages = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const page = await answer({ url: "/recent", query: cursor === null ? {} : { cursor } });
    pages.push(page);
    cursor = JSON.parse(page.body).nextCursor ?? null;
    if (cursor === null) break;
  }
  return pages;
}

describe("one source answers byte for byte as 1.2.0", () => {
  if (process.env.GOLDEN_WRITE === "1") {
    it("writes the golden answers", async () => {
      const answers: Record<string, { status: number; body: string }> = {};
      for (const r of REQUESTS) answers[key(r)] = await answer(r);
      fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
      fs.writeFileSync(GOLDEN, JSON.stringify({ answers, recentPages: await recentPages() }, null, 2) + "\n");
    });
    return;
  }

  const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as { answers: Record<string, { status: number; body: string }>; recentPages: { status: number; body: string }[] };

  it("has an answer for every request", () => {
    expect(Object.keys(golden.answers).sort()).toEqual([...new Set(REQUESTS.map(key))].sort());
  });

  for (const r of REQUESTS) {
    it(key(r), async () => {
      expect(await answer(r)).toEqual(golden.answers[key(r)]);
    });
  }

  it("every /recent page", async () => {
    expect(await recentPages()).toEqual(golden.recentPages);
  });
});
