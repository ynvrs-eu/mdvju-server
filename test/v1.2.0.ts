// The 1.2.0 server's own code, for tests that check a 1.2 server still
// works on a vault this server has used (a downgrade, or two servers on one
// synced vault). Extracted from the git tag v1.2.0 into test/.v1.2.0/
// (git-ignored; inside the repository so its imports find node_modules).
// CI checks out the full history (fetch-depth: 0) for the tag.

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

const TAG = "v1.2.0";
const ROOT = path.resolve(__dirname, "..");
const DEST = path.join(__dirname, ".v1.2.0");

interface V120App {
  createApp(config: { vaultRoot: string; secretsDir: string; authToken?: string; indexTtlMs?: number; extraSources?: { name: string; root: string }[] }): import("express").Express;
}

/** v1.2.0's createApp. Throws, saying how to fix it, if the tag isn't there. */
export async function v120(): Promise<V120App> {
  const marker = path.join(DEST, ".complete");
  if (!fs.existsSync(marker)) {
    try {
      execFileSync("git", ["-C", ROOT, "rev-parse", "--verify", "--quiet", `${TAG}^{commit}`], { stdio: "ignore" });
    } catch {
      throw new Error(`the tag ${TAG} isn't in this clone: run \`git fetch --tags\` (CI: actions/checkout with fetch-depth: 0)`);
    }
    fs.rmSync(DEST, { recursive: true, force: true });
    fs.mkdirSync(DEST, { recursive: true });
    const archive = execFileSync("git", ["-C", ROOT, "archive", "--format=tar", TAG, "src", "shared"]);
    execFileSync("tar", ["-x", "-C", DEST], { input: archive });
    fs.writeFileSync(marker, TAG);
  }
  return (await import(path.join(DEST, "src", "server.ts"))) as V120App;
}
