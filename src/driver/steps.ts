/** The steps a recipe is composed of: worker round, commit, checks, validation. */
import { VALIDATOR_REPORT_SCHEMA, WORKER_REPORT_SCHEMA } from "../core/schemas.ts";
import type { InvocationRecord, ValidatorReport, WorkerReport } from "../core/types.ts";
import { type CheckResult, criterionCheck, runCheck } from "./checks.ts";
import { type AgentCall, callAgent, type WorkContext, type Workspace } from "./context.ts";
import { Git } from "./git.ts";
import { INTERRUPTED, log, type Rejection, type Session } from "./progress.ts";
import { throwIfAborted } from "./stop.ts";
import {
  renderChecks,
  renderCriteria,
  renderEpic,
  renderFailedCheck,
  renderTasks,
  subject,
  textOrNone,
} from "./text.ts";
import type { Verdict } from "./tracker.ts";

export interface WorkerRound {
  report: WorkerReport;
  author: string;
  session?: Session;
}

function workerCall(ctx: WorkContext, notes: string | undefined): AgentCall {
  const { item } = ctx.tracker;
  const continuing = notes
    ? `\n\n### Where this stands\n\nEarlier work on this is already on the current branch. Build on it; do not start over. What is still open:\n\n${notes}`
    : "";
  return {
    outputSchema: WORKER_REPORT_SCHEMA,
    vars: {
      title: item.title,
      body: textOrNone(`${item.body.trim()}${continuing}`),
      criteria: renderCriteria(item.criteria, { status: notes !== undefined }),
      tasks: renderTasks(item.tasks),
      context: textOrNone(ctx.notes),
      checks: renderChecks(ctx.project.checks),
      epic: renderEpic(ctx.epic),
    },
  };
}

/**
 * One worker round. With `fix`, it continues the earlier session where there is
 * one; otherwise a new session gets the full brief plus the notes.
 */
export async function runWorker(
  ctx: WorkContext,
  ws: Workspace,
  fix?: { notes: string; session?: Session },
): Promise<WorkerRound> {
  let notes = fix?.notes;
  if (notes === undefined) {
    const git = new Git(ws.dir);
    if ((await git.isDirty()) || (await git.countCommits(ws.baseSha)) > 0) notes = INTERRUPTED;
  }
  const full = workerCall(ctx, notes);
  const { backend } = ctx.config.roles.worker;
  const resumed: AgentCall | undefined =
    fix?.session?.backend === backend
      ? {
          template: "worker-fix",
          resumeSession: fix.session.id,
          outputSchema: WORKER_REPORT_SCHEMA,
          vars: { fix_notes: fix.notes, criteria: renderCriteria(ctx.tracker.item.criteria, { status: true }) },
        }
      : undefined;
  // If the session cannot be resumed, the retry must not depend on it.
  const { record, result } = await callAgent(ctx, "worker", ws.dir, resumed ?? full, { retry: full });
  return {
    report: result.output as WorkerReport,
    author: authorOf(record),
    session: record.sessionId ? { id: record.sessionId, backend: record.backend } : undefined,
  };
}

const authorOf = (record: InvocationRecord) =>
  `${record.role}:${record.backend}/${record.reportedModel ?? record.model}`;

export async function noteWorkerRound(ctx: WorkContext, { report, author }: WorkerRound): Promise<void> {
  const concerns = (report.concerns ?? []).filter((concern) => concern.trim());
  const text = [report.summary, concerns.length > 0 && `Concerns:\n${concerns.map((c) => `- ${c}`).join("\n")}`]
    .filter(Boolean)
    .join("\n\n");
  if (text) await ctx.tracker.note(author, text);
}

/** Commit what the worker left uncommitted and make sure the branch holds some work. */
export async function settle(ctx: WorkContext, ws: Workspace): Promise<Rejection | undefined> {
  const git = new Git(ws.dir);
  const reject = (notes: string): Rejection => ({ notes, checksOnly: false });

  const marked = await git.filesWithMarkers(await git.unmergedFiles());
  if (marked.length > 0) {
    return reject(`A merge is unfinished. These files still have conflict markers: ${marked.join(", ")}.`);
  }
  if ((await git.currentBranch()) !== ws.branch) {
    if (!(await git.isAncestor(`refs/heads/${ws.branch}`, "HEAD"))) {
      return reject(
        `The checkout is no longer on the branch \`${ws.branch}\`, and the current commit does not contain that branch. Get the work onto \`${ws.branch}\` and leave it checked out.`,
      );
    }
    await git.run(["checkout", "--quiet", "-B", ws.branch]);
  }
  const committed = await git.commitAll(subject(ctx.tracker.item.title));
  if (typeof committed === "object") {
    return reject(`Committing the changes failed. Fix what it reports:\n\n~~~\n${committed.failed}\n~~~`);
  }
  if ((await git.countCommits(ws.baseSha)) === 0) {
    return reject(
      "Nothing was committed: the branch has no changes beyond its starting point. Implement the work and commit it.",
    );
  }
  return undefined;
}

export interface ChecksOutcome {
  checks: CheckResult[];
  verdicts: Verdict[];
  failures: number;
  rejection?: Rejection;
}

/** Project checks, then command criteria. All of them run, so one round can fix everything. */
export async function runChecks(
  ctx: WorkContext,
  ws: Workspace,
  onCheck: (check: CheckResult) => Promise<unknown> = (check) => ctx.run.append(check),
): Promise<ChecksOutcome> {
  const git = new Git(ws.dir);
  const head = await git.head();
  const checks: CheckResult[] = [];
  const verdicts: Verdict[] = [];
  const failed: string[] = [];

  try {
    for (const check of ctx.project.checks) {
      const result = await runCheck(check, ws.dir, ctx.signal);
      throwIfAborted(ctx.signal);
      checks.push(result);
      await onCheck(result);
      if (result.exitCode !== 0) failed.push(renderFailedCheck(result));
    }
    for (const criterion of ctx.tracker.item.criteria.filter((c) => c.kind === "command")) {
      const result = await runCheck(criterionCheck(criterion), ws.dir, ctx.signal);
      throwIfAborted(ctx.signal);
      checks.push(result);
      await onCheck(result);
      const tail = result.outputTail.trim();
      verdicts.push({
        criterionId: criterion.id,
        status: result.exitCode === 0 ? "met" : "unmet",
        evidence: `exited with ${result.exitCode}${tail ? `\n${tail}` : ""}`,
        by: "check",
      });
      if (result.exitCode !== 0) failed.push(renderFailedCheck(result, criterion));
    }
  } finally {
    // Everything was committed before, so what is left now was produced by the checks.
    await git.restore(ws.branch, head);
  }
  return {
    checks,
    verdicts,
    failures: failed.length,
    rejection: failed.length > 0 ? { notes: failed.join("\n\n"), checksOnly: true } : undefined,
  };
}

export interface ValidationOutcome {
  verdicts: Verdict[];
  met: number;
  rejection?: Rejection;
}

/** Have the validator judge the judged criteria. Without any, there is nothing to ask. */
export async function validate(ctx: WorkContext, ws: Workspace, workSummary: string): Promise<ValidationOutcome> {
  const { item } = ctx.tracker;
  const criteria = item.criteria.filter((c) => c.kind === "judged");
  if (criteria.length === 0) return { verdicts: [], met: 0 };

  const git = new Git(ws.dir);
  const head = await git.head();
  const { record, result } = await callAgent(
    ctx,
    "validator",
    ws.dir,
    {
      outputSchema: VALIDATOR_REPORT_SCHEMA,
      vars: {
        title: item.title,
        body: textOrNone(item.body),
        criteria: renderCriteria(criteria),
        diff_base: ws.baseSha,
        context: textOrNone(ctx.notes),
        worker_summary: textOrNone(workSummary),
      },
    },
    {
      // It needs write access to run tests and builds, but its edits must never ship.
      after: async () => {
        const moved = (await git.head()) !== head || (await git.currentBranch()) !== ws.branch;
        if (!moved && !(await git.isDirty())) return;
        await git.restore(ws.branch, head);
        await log(ctx.run, "The validator modified the checkout; it was reset.");
      },
    },
  );

  const report = result.output as ValidatorReport;
  const verdicts = criteria.map((criterion): Verdict => {
    const given = report.verdicts.findLast((v) => v.id === criterion.id);
    return {
      criterionId: criterion.id,
      status: given?.status === "met" ? "met" : "unmet",
      evidence: given?.evidence ?? "The validator gave no verdict on this criterion.",
      by: "validator",
    };
  });
  const unmet = verdicts.filter((v) => v.status === "unmet");
  const fixNotes = report.fixNotes?.trim();
  if (unmet.length === 0) {
    if (fixNotes) await ctx.tracker.note(authorOf(record), `Passed, with remarks:\n\n${fixNotes}`);
    return { verdicts, met: verdicts.length };
  }
  const lines = unmet.map((v) => {
    const text = criteria.find((c) => c.id === v.criterionId)?.text;
    return `- Criterion ${v.criterionId} is not met: ${text}\n  Evidence: ${v.evidence}`;
  });
  return {
    verdicts,
    met: verdicts.length - unmet.length,
    rejection: { notes: [lines.join("\n"), fixNotes].filter(Boolean).join("\n\n"), checksOnly: false },
  };
}
