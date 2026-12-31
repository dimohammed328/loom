import type { NeedsYou } from "../../core/types.ts";
import type { WorkContext, Workspace } from "../context.ts";
import type { Start } from "../progress.ts";

export interface RecipeContext extends WorkContext {
  /** The item's own worktree. Whatever is on its branch when the recipe passes is what ships. */
  readonly workspace: Workspace;
  readonly start: Start;
  /** Worker rounds this run has already completed (when it is being resumed). */
  readonly workerRounds: number;
  /** A throwaway worktree starting from the same commit. */
  scratch(name: string): Promise<Workspace & { remove(): Promise<void> }>;
}

export type RecipeResult = { outcome: "pass" } | { outcome: "needs-you"; reason: NeedsYou["reason"]; detail: string };

/** Produces the work on the workspace's branch. May throw a Stop to end the run early. */
export type Recipe = (ctx: RecipeContext) => Promise<RecipeResult>;
