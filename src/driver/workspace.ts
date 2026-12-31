/** Finds the project's checkout and gives items their worktrees and branches. */
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Config, type Item, LoomError, type Project, type Store } from "../core/types.ts";
import type { Workspace } from "./context.ts";
import { Git } from "./git.ts";
import { withLock } from "./locks.ts";
import { branchName } from "./text.ts";

const isDirectory = (path: string) =>
  stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

export async function findCheckout(store: Store, project: string, given?: string): Promise<Git> {
  const path = given ?? (await store.getCheckout(project));
  if (!path) {
    throw new LoomError(
      "config",
      `no local checkout is known for project "${project}"; run \`loom project add\` inside the repo`,
    );
  }
  const checkout = new Git(resolve(path));
  if (!(await isDirectory(checkout.dir)) || !(await checkout.isWorkTree())) {
    throw new LoomError(
      "config",
      `the checkout of project "${project}" at ${checkout.dir} is not a git repository; run \`loom project add\` inside the repo`,
    );
  }
  return checkout;
}

export const itemWorktree = (store: Store, item: Item) => join(store.worktreesDir(item.project), item.id);
export const itemLock = (store: Store, item: Item) => join(store.worktreesDir(item.project), `.${item.id}.lock`);
/** Held while anything changes an epic's integration worktree. */
export const mergeLock = (store: Store, epic: Item) => join(store.worktreesDir(epic.project), `.${epic.id}.merge.lock`);

/** Adding worktrees and picking branch names must not happen twice at once in one repository. */
const lockRepository = <T>(store: Store, project: string, task: () => Promise<T>) =>
  withLock(join(store.worktreesDir(project), ".repository.lock"), task);

async function defaultBase(checkout: Git, project: Project): Promise<string> {
  for (const ref of [`refs/remotes/origin/${project.defaultBranch}`, `refs/heads/${project.defaultBranch}`]) {
    if (await checkout.commit(ref)) return ref;
  }
  throw new LoomError("git", `no branch "${project.defaultBranch}" in ${checkout.dir} or on its origin`);
}

export interface OpenedWorkspace extends Workspace {
  /** The branch existed already and holds earlier work. */
  reused: boolean;
  /** Set when origin could not be reached and the last known state was used. */
  warning?: string;
}

/** The item's worktree: the one it already has, or a new branch from `baseRef` (default: the project's default branch). */
export async function openWorkspace(
  store: Store,
  checkout: Git,
  project: Project,
  config: Config,
  itemId: string,
  opts: { baseRef?: string; baseSha?: string } = {},
): Promise<OpenedWorkspace> {
  return lockRepository(store, project.name, async () => {
    const item = await store.requireItem(itemId);
    const dir = itemWorktree(store, item);

    if (item.branch && (await checkout.branchExists(item.branch))) {
      if (!(await isDirectory(dir)) || !(await new Git(dir).isWorkTreeRoot())) {
        await checkout.removeWorktree(dir);
        await checkout.addWorktree(dir, item.branch);
      }
      await new Git(dir).catchUp(item.branch);
      const baseRef = opts.baseRef ?? (await defaultBase(checkout, project));
      const baseSha = opts.baseSha ?? (await checkout.mergeBase(`refs/heads/${item.branch}`, baseRef));
      if (!baseSha) throw new LoomError("git", `branch "${item.branch}" shares no history with ${baseRef}`);
      return { dir, branch: item.branch, baseSha, reused: true };
    }

    let warning: string | undefined;
    if (!opts.baseRef && (await checkout.hasOrigin())) {
      const failed = await checkout.fetchBranch(project.defaultBranch);
      if (failed) warning = `Could not fetch ${project.defaultBranch} from origin; using what is here. ${failed}`;
    }
    const baseSha = (await checkout.commit(opts.baseRef ?? (await defaultBase(checkout, project))))!;
    const branch = await checkout.freeBranchName(branchName(config, item));
    await store.updateItem(item.id, { branch });
    await checkout.removeWorktree(dir);
    await checkout.addWorktree(dir, branch, baseSha);
    return { dir, branch, baseSha, reused: false, warning };
  });
}

/** A worktree on a local branch that is deleted together with it. */
export async function openScratch(
  store: Store,
  checkout: Git,
  project: string,
  name: string,
  branch: string,
  baseSha: string,
): Promise<Workspace & { remove(): Promise<void> }> {
  const dir = join(store.worktreesDir(project), name);
  return lockRepository(store, project, async () => {
    // Left over from a run that was killed.
    const stale = (await isDirectory(dir)) && (await new Git(dir).isWorkTreeRoot());
    const staleBranch = stale ? await new Git(dir).currentBranch() : undefined;
    await checkout.removeWorktree(dir);
    if (staleBranch) await checkout.deleteBranch(staleBranch);

    const free = await checkout.freeBranchName(branch);
    await checkout.addWorktree(dir, free, baseSha);
    return {
      dir,
      branch: free,
      baseSha,
      remove: () =>
        lockRepository(store, project, async () => {
          await checkout.removeWorktree(dir);
          await checkout.deleteBranch(free);
        }),
    };
  });
}

export async function removeItemWorktree(
  store: Store,
  checkout: Git,
  item: Item,
  opts: { deleteBranch?: string } = {},
): Promise<void> {
  await lockRepository(store, item.project, async () => {
    await checkout.removeWorktree(itemWorktree(store, item));
    if (opts.deleteBranch) await checkout.deleteBranch(opts.deleteBranch);
  });
}
