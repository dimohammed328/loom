/** What the steps of a run share: the item, its configuration, and a way to call agents. */
import type { AgentResult, Config, InvocationRecord, Item, JsonSchema, Project, RoleName, RunHandle } from "../core/types.ts";
import { type InvokeContext, invokeRole } from "./invoke.ts";
import { needsYou, Stop, throwIfAborted } from "./stop.ts";
import type { Tracker } from "./tracker.ts";

/** A worktree with the branch checked out in it and the commit the work started from. */
export interface Workspace {
  dir: string;
  branch: string;
  baseSha: string;
}

export interface AgentCall {
  vars: Record<string, string>;
  outputSchema: JsonSchema;
  template?: string;
  resumeSession?: string;
}

export interface WorkContext {
  readonly tracker: Tracker;
  readonly project: Project;
  readonly config: Config;
  readonly run: RunHandle;
  readonly signal?: AbortSignal;
  /** The project's standing notes. */
  readonly notes: string;
  /** Epic the story belongs to. */
  readonly epic?: Item;
  readonly invoke: Omit<InvokeContext, "cwd">;
  /** Called when a backend reports its usage limit, so that no new work is scheduled. */
  readonly onUsageLimit: () => void;
}

/**
 * Call an agent, once more if it fails (with `retry` if given). Throws a Stop
 * when the run is aborted, the usage limit is reached, or both calls fail.
 * `after` runs after each call, whatever its result.
 */
export async function callAgent(
  ctx: WorkContext,
  role: RoleName,
  cwd: string,
  call: AgentCall,
  opts: { retry?: AgentCall; after?: () => Promise<void> } = {},
): Promise<{ record: InvocationRecord; result: AgentResult }> {
  let failure = "";
  for (const { vars, ...options } of [call, opts.retry ?? call]) {
    throwIfAborted(ctx.signal);
    const done = await invokeRole({ ...ctx.invoke, cwd }, role, vars, { access: "write", ...options });
    await opts.after?.();
    if (done.result.ok) return done;
    const { kind, message } = done.result.error ?? { kind: "failed", message: "no reason given" };
    if (kind === "aborted" || ctx.signal?.aborted) throw new Stop({ kind: "aborted" });
    if (kind === "usage-limit") {
      ctx.onUsageLimit();
      throw needsYou(
        "usage-limit",
        `The usage limit was reached during the ${role} step: ${message}\n\nEverything done so far is kept. Retry when the limit has reset.`,
      );
    }
    failure = `${kind}: ${message}`;
  }
  throw needsYou(
    "agent-error",
    `The ${role} step failed twice (${failure}).\n\nThe branch and its checkout are kept. Check the run's transcripts, then retry.`,
  );
}
