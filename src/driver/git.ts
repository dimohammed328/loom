/** Thin wrapper over the `git` and `gh` CLIs, bound to one directory (a checkout or a worktree). */
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { LoomError } from "../core/types.ts";
import { exec, type ExecResult } from "./exec.ts";

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
}

export type CommitResult = "committed" | "nothing" | { failed: string };
export type MergeResult =
  | { status: "merged" }
  | { status: "conflict"; files: string[] }
  | { status: "error"; message: string };

const CONFLICT_MARKER = /^(<{7}|>{7}) /m;

const output = (result: ExecResult) => (result.stderr.trim() || result.stdout.trim()).slice(-4000);

export class Git {
  constructor(readonly dir: string) {}

  /** Run git here and return the raw result. */
  raw(args: string[], opts: { env?: Record<string, string>; stdin?: string } = {}): Promise<ExecResult> {
    return exec(["git", "-C", this.dir, ...args], { cwd: "/", ...opts });
  }

  /** Run git here; returns trimmed stdout, throws LoomError("git") on failure. */
  async run(args: string[], opts: { env?: Record<string, string>; stdin?: string } = {}): Promise<string> {
    const result = await this.raw(args, opts);
    if (result.code !== 0) {
      throw new LoomError("git", `git ${args.slice(0, 2).join(" ")} failed in ${this.dir}: ${output(result)}`);
    }
    return result.stdout.trim();
  }

  private async lines(args: string[]): Promise<string[]> {
    return (await this.run(args)).split("\n").filter(Boolean);
  }

  // ── reading ──

  /** The commit a revision points at, or undefined when it does not resolve. */
  async commit(rev: string): Promise<string | undefined> {
    const result = await this.raw(["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  async head(): Promise<string> {
    return this.run(["rev-parse", "HEAD"]);
  }

  /** Current branch name, or undefined when HEAD is detached. */
  async currentBranch(): Promise<string | undefined> {
    const result = await this.raw(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  async isWorkTree(): Promise<boolean> {
    const result = await this.raw(["rev-parse", "--is-inside-work-tree"]);
    return result.code === 0 && result.stdout.trim() === "true";
  }

  /** True when this directory is itself the top of a work tree, not merely inside one. */
  async isWorkTreeRoot(): Promise<boolean> {
    const result = await this.raw(["rev-parse", "--show-toplevel"]);
    if (result.code !== 0) return false;
    try {
      return realpathSync(result.stdout.trim()) === realpathSync(this.dir);
    } catch {
      return false;
    }
  }

  async isDirty(): Promise<boolean> {
    return (await this.run(["status", "--porcelain"])) !== "";
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.raw(["merge-base", "--is-ancestor", ancestor, descendant])).code === 0;
  }

  async mergeBase(a: string, b: string): Promise<string | undefined> {
    const result = await this.raw(["merge-base", a, b]);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  async countCommits(base: string, tip = "HEAD"): Promise<number> {
    return Number(await this.run(["rev-list", "--count", `${base}..${tip}`]));
  }

  /** Changes from `from` to `to`; without `to`, up to the tracked files in the working tree. */
  async diffStat(from: string, to?: string): Promise<DiffStat> {
    const text = await this.run(["diff", "--shortstat", from, ...(to ? [to] : []), "--"]);
    const count = (pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? 0);
    return {
      files: count(/(\d+) files? changed/),
      insertions: count(/(\d+) insertions?\(/),
      deletions: count(/(\d+) deletions?\(/),
    };
  }

  // ── remote ──

  async hasOrigin(): Promise<boolean> {
    return (await this.lines(["remote"])).includes("origin");
  }

  /** Update origin/<branch>. Returns an error message instead of throwing, e.g. when offline. */
  async fetchBranch(branch: string): Promise<string | undefined> {
    const result = await this.raw([
      "fetch",
      "--quiet",
      "--no-tags",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]);
    return result.code === 0 ? undefined : output(result);
  }

  /** Push a branch under its own name. Returns an error message on failure. */
  async push(branch: string): Promise<string | undefined> {
    const result = await this.raw(["push", "--quiet", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    return result.code === 0 ? undefined : output(result);
  }

  // ── branches and worktrees ──

  async branchExists(branch: string): Promise<boolean> {
    return (await this.commit(`refs/heads/${branch}`)) !== undefined;
  }

  /** `name`, or `name-2`, `name-3`, … if it is taken locally or on origin. */
  async freeBranchName(name: string): Promise<string> {
    const taken = new Set(
      (await this.lines(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"])).map((ref) =>
        ref.replace(/^refs\/(heads|remotes\/origin)\//, ""),
      ),
    );
    if (await this.hasOrigin()) {
      // Remote branches that were never fetched. Offline, the local view has to do.
      const remote = await this.raw(["ls-remote", "--heads", "origin"]);
      for (const line of remote.stdout.split("\n")) {
        const ref = line.split("\t")[1];
        if (ref) taken.add(ref.replace(/^refs\/heads\//, ""));
      }
    }
    // "a" and "a/b" cannot both be branches.
    const free = (candidate: string) =>
      [...taken].every(
        (ref) => ref !== candidate && !ref.startsWith(`${candidate}/`) && !candidate.startsWith(`${ref}/`),
      );
    for (let n = 1; n <= 1000; n++) {
      const candidate = n === 1 ? name : `${name}-${n}`;
      if (free(candidate)) return candidate;
    }
    throw new LoomError("git", `no free branch name for "${name}"`);
  }

  /** Add a worktree at `path`; with `base` the branch is created there, otherwise it must exist. */
  async addWorktree(path: string, branch: string, base?: string): Promise<void> {
    await this.run(["worktree", "prune"]);
    await this.run(
      base === undefined
        ? ["worktree", "add", "--quiet", path, branch]
        : ["worktree", "add", "--quiet", "--no-track", "-b", branch, path, base],
    );
  }

  /** Remove a worktree and whatever is left of its directory. */
  async removeWorktree(path: string): Promise<void> {
    await this.raw(["worktree", "remove", "--force", "--force", path]);
    await rm(path, { recursive: true, force: true });
    await this.raw(["worktree", "prune"]);
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.raw(["branch", "-D", "--", branch]);
  }

  // ── changing a worktree ──

  /** Commit everything that is not ignored. A refusal (such as a commit hook) is returned, not thrown. */
  async commitAll(message: string): Promise<CommitResult> {
    if (!(await this.isDirty()) && !(await this.mergeInProgress())) return "nothing";
    const added = await this.raw(["add", "-A"]);
    if (added.code !== 0) return { failed: output(added) };
    const staged = await this.raw(["diff", "--cached", "--quiet"]);
    if (staged.code === 0 && !(await this.mergeInProgress())) return "nothing";
    const result = await this.raw(["commit", "--quiet", "-m", message]);
    return result.code === 0 ? "committed" : { failed: output(result) };
  }

  /** Put the worktree back to `branch` at `sha`, dropping changes and untracked files. Ignored files stay. */
  async restore(branch: string, sha: string): Promise<void> {
    if ((await this.currentBranch()) !== branch) await this.run(["checkout", "--quiet", "--force", branch, "--"]);
    await this.run(["reset", "--quiet", "--hard", sha]);
    await this.run(["clean", "-fdq"]);
  }

  async mergeInProgress(): Promise<boolean> {
    return (await this.commit("MERGE_HEAD")) !== undefined;
  }

  async abortMerge(): Promise<void> {
    if (!(await this.mergeInProgress())) return;
    if ((await this.raw(["merge", "--abort"])).code !== 0) await this.run(["reset", "--quiet", "--hard", "HEAD"]);
  }

  /** Merge `ref` into the current branch. On conflict the merge is left in progress. */
  async merge(ref: string, message: string): Promise<MergeResult> {
    const result = await this.raw(["merge", "--no-ff", "--quiet", "-m", message, ref]);
    if (result.code === 0) return { status: "merged" };
    const files = await this.unmergedFiles();
    if (files.length > 0) return { status: "conflict", files };
    await this.abortMerge();
    return { status: "error", message: output(result) };
  }

  async unmergedFiles(): Promise<string[]> {
    return (await this.run(["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter(Boolean);
  }

  /** Those of `files` that still contain conflict markers. */
  async filesWithMarkers(files: string[]): Promise<string[]> {
    const marked = await Promise.all(
      files.map(async (file) => {
        const content = await Bun.file(join(this.dir, file))
          .text()
          .catch(() => "");
        return CONFLICT_MARKER.test(content);
      }),
    );
    return files.filter((_, i) => marked[i]);
  }

  /** Take in commits pushed to origin/<branch> by someone else, when that is a plain fast-forward. */
  async catchUp(branch: string): Promise<void> {
    const remote = `refs/remotes/origin/${branch}`;
    if (!(await this.commit(remote))) return;
    await this.fetchBranch(branch);
    if (await this.isDirty()) return;
    await this.raw(["merge", "--quiet", "--ff-only", remote]);
  }

  // ── gh ──

  /** The branch's open pull request, or a new one. */
  async ensurePr(pr: {
    title: string;
    body: string;
    base: string;
    head: string;
    draft: boolean;
  }): Promise<{ url: string } | { failed: string }> {
    const gh = (args: string[]) => exec(["gh", ...args], { cwd: this.dir });
    const url = (text: string) => text.match(/https?:\/\/\S+/g)?.at(-1);

    const existing = await gh(["pr", "view", pr.head, "--json", "url,state", "--jq", 'select(.state=="OPEN").url']);
    const open = existing.code === 0 ? url(existing.stdout) : undefined;
    if (open) return { url: open };

    const args = ["pr", "create", "--title", pr.title, "--body", pr.body, "--base", pr.base, "--head", pr.head];
    const created = await gh(pr.draft ? [...args, "--draft"] : args);
    const found = created.code === 0 ? url(created.stdout) : undefined;
    return found ? { url: found } : { failed: output(created) || "gh pr create did not report a pull request URL" };
  }
}
