import type { CheckResult } from "../checks.ts";
import { Git } from "../git.ts";
import { log, marks, type Rejection } from "../progress.ts";
import {
  type ChecksOutcome,
  noteWorkerRound,
  runChecks,
  runWorker,
  settle,
  validate,
  type ValidationOutcome,
  type WorkerRound,
} from "../steps.ts";
import { Stop } from "../stop.ts";
import { workRounds } from "./rounds.ts";
import type { Recipe, RecipeContext } from "./types.ts";

interface Candidate {
  number: number;
  head: string;
  round: WorkerRound;
  rejection?: Rejection;
  checks?: ChecksOutcome;
  validation?: ValidationOutcome;
  diffSize: number;
}

async function attempt(ctx: RecipeContext, number: number, cleanups: (() => Promise<void>)[]): Promise<Candidate> {
  const ws = await ctx.scratch(String(number));
  cleanups.push(ws.remove);
  const git = new Git(ws.dir);
  const round = await runWorker(ctx, ws);
  const unsettled = await settle(ctx, ws);
  const candidate = async (rest: Partial<Candidate>): Promise<Candidate> => {
    const head = await git.head();
    const { insertions, deletions } = await git.diffStat(ws.baseSha, head);
    return { number, head, round, diffSize: insertions + deletions, ...rest };
  };
  if (unsettled) return candidate({ rejection: unsettled });

  // Recorded once the winner is known, so that the run's last word on each check is about the winner.
  const checks = await runChecks(ctx, ws, async (check: CheckResult) => {
    await log(ctx.run, `Candidate ${number}: ${check.name} exited with ${check.exitCode}.`);
  });
  if (checks.rejection) return candidate({ checks, rejection: checks.rejection });
  const validation = await validate(ctx, ws, round.report.summary ?? "");
  return candidate({ checks, validation, rejection: validation.rejection });
}

/** Best first: passes, then fewest failed checks, then most criteria met, then the smallest change. */
function better(a: Candidate, b: Candidate): number {
  const rank = (c: Candidate) => [
    c.rejection ? 1 : 0,
    c.checks ? c.checks.failures : Number.MAX_SAFE_INTEGER,
    -(c.validation?.met ?? 0),
    c.diffSize,
    c.number,
  ];
  const [left, right] = [rank(a), rank(b)];
  const i = left.findIndex((value, index) => value !== right[index]);
  return i < 0 ? 0 : left[i]! - right[i]!;
}

/** Several workers try independently; the best result goes on, with fix rounds if it needs them. */
export const bestOfN: Recipe = async (ctx) => {
  // Work already on the item's branch is continued, not raced against new attempts.
  if (ctx.start.kind !== "fresh") return workRounds(ctx, { validator: true });

  await marks.candidates(ctx.run);
  const cleanups: (() => Promise<void>)[] = [];
  try {
    const numbers = Array.from({ length: ctx.config.run.bestOf }, (_, i) => i + 1);
    const settled = await Promise.allSettled(numbers.map((number) => attempt(ctx, number, cleanups)));
    const candidates = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : [])).sort(better);
    const errors = settled.flatMap((s) => (s.status === "rejected" ? [s.reason] : []));
    const fatal = errors.find((error) => !(error instanceof Stop) || error.why.kind !== "needs-you");
    if (fatal) throw fatal;
    const winner = candidates[0];
    if (!winner) throw errors[0];

    await new Git(ctx.workspace.dir).restore(ctx.workspace.branch, winner.head);
    await marks.selected(ctx.run, `${winner.number} of ${numbers.length}.`);
    for (const candidate of candidates.toReversed()) {
      for (const check of candidate.checks?.checks ?? []) await ctx.run.append(check);
    }
    await noteWorkerRound(ctx, winner.round);
    await ctx.tracker.verdicts([...(winner.checks?.verdicts ?? []), ...(winner.validation?.verdicts ?? [])]);
    if (!winner.rejection) return { outcome: "pass" };

    await marks.rejected(ctx.run, winner.rejection);
    // The winner's session belongs to a directory that is about to go away, so it is not resumed.
    return await workRounds(ctx, {
      validator: true,
      start: { kind: "fix", ...winner.rejection },
      workerRounds: 1,
    });
  } finally {
    for (const remove of cleanups) await remove();
  }
};
