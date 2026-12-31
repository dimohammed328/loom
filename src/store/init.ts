import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { LoomError } from "../core/types.ts";
import { readText, writeAtomic } from "./fs.ts";

const IGNORED = ["worktrees/", "local.toml"];

/** Create the store directory, its .gitignore and its own git repo. Idempotent. */
export async function initStore(root: string): Promise<void> {
  mkdirSync(join(root, "projects"), { recursive: true });

  const path = join(root, ".gitignore");
  const current = readText(path) ?? "";
  const lines = current.split(/\r?\n/);
  const missing = IGNORED.filter((entry) => !lines.includes(entry));
  if (missing.length) {
    const separator = current && !current.endsWith("\n") ? "\n" : "";
    writeAtomic(path, `${current}${separator}${missing.join("\n")}\n`);
  }

  // Only a .git of its own counts: the store may sit inside some other repo.
  if (!existsSync(join(root, ".git"))) {
    const result = Bun.spawnSync(["git", "init", "--quiet"], { cwd: root, stderr: "pipe" });
    if (!result.success) {
      throw new LoomError("git", `git init failed in ${root}: ${result.stderr.toString().trim()}`);
    }
  }
}
