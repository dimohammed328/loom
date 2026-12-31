import { marks, type Rejection, type Start } from "../progress.ts";
import { noteWorkerRound, runChecks, runWorker, settle, validate } from "../steps.ts";
import type { RecipeContext, RecipeResult } from "./types.ts";

function exhausted(rejection: Rejection, rounds: number): RecipeResult {
  const what = rejection.checksOnly ? "Checks still fail" : "The work still does not pass";
  return {
    outcome: "needs-you",
    reason: rejection.checksOnly ? "checks-failing" : "budget-exhausted",
    detail: `${what} after ${rounds} worker round${rounds === 1 ? "" : "s"}. The branch and its checkout are kept: add a note with guidance if you have any, then retry.\n\nStill open:\n\n${rejection.notes}`,
  };
}

async function evaluate(
  ctx: RecipeContext,
  workerSummary: string,
  opts: { validator: boolean },
): Promise<Rejection | undefined> {
  const ws = ctx.workspace;
  const unsettled = await settle(ctx, ws);
  if (unsettled) return unsettled;
  const checks = await runChecks(ctx, ws);
  await ctx.tracker.verdicts(checks.verdicts);
  if (checks.rejection || !opts.validator) return checks.rejection;
  const validation = await validate(ctx, ws, workerSummary);
  await ctx.tracker.verdicts(validation.verdicts);
  return validation.rejection;
}

/** Worker, evaluation, fix rounds, until the work passes or the budget is spent. */
export async function workRounds(
  ctx: RecipeContext,
  opts: { validator: boolean; start?: Start; workerRounds?: number },
): Promise<RecipeResult> {
  let start = opts.start ?? ctx.start;
  let rounds = opts.workerRounds ?? ctx.workerRounds;
  let session = "session" in start ? start.session : undefined;
  let summary = start.kind === "evaluate" ? (start.workerSummary ?? "") : "";

  for (;;) {
    if (start.kind === "fix" && rounds > ctx.config.run.maxFixRounds) return exhausted(start, rounds);
    if (start.kind !== "evaluate") {
      const round = await runWorker(ctx, ctx.workspace, start.kind === "fix" ? start : undefined);
      rounds++;
      session = round.session;
      summary = round.report.summary ?? "";
      await noteWorkerRound(ctx, round);
    }
    const rejection = await evaluate(ctx, summary, opts);
    if (!rejection) return { outcome: "pass" };
    await marks.rejected(ctx.run, rejection);
    start = { kind: "fix", ...rejection, session };
  }
}
