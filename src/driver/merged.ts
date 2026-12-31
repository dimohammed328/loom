/** Closes the loop on published work once it has been merged. */
import { type App, type Item, LoomError } from "../core/types.ts";
import { Git } from "./git.ts";
import { trackItem } from "./tracker.ts";
import { findCheckout, removeItemWorktree } from "./workspace.ts";

/** Mark an item in review as done and delete its local branch. */
export async function markMerged(deps: Pick<App, "store" | "runlog">, itemId: string): Promise<Item> {
  const { store, runlog } = deps;
  const item = await store.requireItem(itemId);
  if (item.status !== "needs-you" || item.needsYou?.reason !== "review") {
    throw new LoomError("conflict", `"${item.title}" (${item.id}) is not in review`);
  }
  const [latest] = await runlog.list({ project: item.project, itemId, kind: "run", limit: 1 });
  let done: Item;
  if (latest) {
    const tracker = trackItem(store, await runlog.open(latest.id), item);
    await tracker.transition("done", "The published work was merged.");
    done = tracker.item;
  } else {
    done = await store.updateItem(itemId, { status: "done" });
  }

  const checkout = await findCheckout(store, item.project).catch(() => undefined);
  if (checkout && item.branch && (await onlyPublished(checkout, item.branch, latest?.headSha))) {
    await removeItemWorktree(store, checkout, item, { deleteBranch: item.branch });
  }
  return done;
}

/** False when the local branch has commits that were never published, which deleting it would lose. */
async function onlyPublished(checkout: Git, branch: string, publishedSha: string | undefined): Promise<boolean> {
  for (const ref of [publishedSha, `refs/remotes/origin/${branch}`]) {
    if (ref && (await checkout.isAncestor(`refs/heads/${branch}`, ref))) return true;
  }
  return false;
}
