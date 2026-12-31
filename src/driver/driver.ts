/** Schedules items, takes each through its recipe, and owns every status change on the way. */
import {
  type App,
  type Config,
  type Driver,
  type DriverEvent,
  type Item,
  LoomError,
  type NeedsYou,
  type Project,
  type RunEvent,
  type RunHandle,
  type RunOptions,
  type RunOutcome,
  type RunRecord,
  type RunSummary,
} from "../core/types.ts";
import { mergeConfig } from "../config/index.ts";
import type { WorkContext, Workspace } from "./context.ts";
import { Git } from "./git.ts";
import { integrate, publish, tidyIntegration } from "./land.ts";
import { isLocked, tryLock, withLock } from "./locks.ts";
import { chooseStart, log, marks, readProgress, reviewNotes } from "./progress.ts";
import { recipes } from "./recipes/index.ts";
import type { Recipe } from "./recipes/types.ts";
import { noteWorkerRound, runChecks, runWorker, settle, validate } from "./steps.ts";
import { needsYou, Stop, throwIfAborted } from "./stop.ts";
import { overridesLabel } from "./text.ts";
import { trackCopy, type Tracker, trackItem } from "./tracker.ts";
import {
  findCheckout,
  itemLock,
  mergeLock,
  openScratch,
  openWorkspace,
  removeItemWorktree,
} from "./workspace.ts";

export type DriverDeps = Pick<App, "store" | "runlog" | "prompts" | "backends" | "resolveConfig">;

/** One call of run(), drain() or replay(). */
interface Session {
  opts: RunOptions;
  /** A backend hit its usage limit: finish what is in flight, start nothing new. */
  limited: boolean;
}

type Recorded = { record: RunRecord; events: RunEvent[] };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function findRecipe(config: Config): Recipe {
  const { recipe } = config.run;
  if (!Object.hasOwn(recipes, recipe)) {
    throw new LoomError("config", `run.recipe: unknown recipe "${recipe}" (known: ${Object.keys(recipes).join(", ")})`);
  }
  return recipes[recipe]!;
}

export function createDriver(deps: DriverDeps): Driver {
  const { store, runlog, prompts, backends, resolveConfig } = deps;

  function emit(session: Session, event: DriverEvent): void {
    try {
      session.opts.onEvent?.(event);
    } catch (error) {
      // A broken viewer must not fail the run.
      console.error("driver event listener failed:", error);
    }
  }

  async function requireProject(name: string): Promise<Project> {
    const project = await store.getProject(name);
    if (!project) throw new LoomError("not-found", `no project named "${name}"`);
    return project;
  }

  async function checkRunnable(item: Item): Promise<void> {
    const refuse = (why: string) => new LoomError("invalid", `"${item.title}" (${item.id}) ${why}`);
    if (item.status === "draft") throw refuse(`needs approval first: loom approve ${item.id}`);
    if (item.status === "done" || item.status === "dropped") throw refuse(`is ${item.status}`);
    if (item.status === "needs-you") throw refuse(`is waiting for you; when it is resolved: loom retry ${item.id}`);
    if (item.status === "running") return;
    const blockers: string[] = [];
    for (const id of item.dependsOn) {
      const dependency = await store.getItem(id);
      if (dependency?.status !== "done") blockers.push(dependency ? `"${dependency.title}" (${id})` : id);
    }
    if (blockers.length > 0) throw refuse(`depends on unfinished work: ${blockers.join(", ")}`);
  }

  /** Runs `task` as the only one working on the item, in this process or any other. */
  async function exclusively<T>(item: Item, task: (current: Item) => Promise<T>): Promise<T> {
    const release = await tryLock(itemLock(store, item));
    if (!release) throw new LoomError("conflict", `"${item.title}" (${item.id}) is already being run`);
    try {
      const current = await store.requireItem(item.id);
      await checkRunnable(current);
      return await task(current);
    } finally {
      await release();
    }
  }

  /** The item's earlier runs, newest first. */
  async function history(item: Item): Promise<Recorded[]> {
    const records = await runlog.list({ project: item.project, itemId: item.id, kind: "run" });
    return (await Promise.all(records.map((record) => runlog.get(record.id)))).filter((run) => run !== undefined);
  }

  /** Re-open the run a running item was in the middle of, or start a new one. */
  async function openRun(
    item: Item,
    past: Recorded[],
    config: Config,
    session: Session,
  ): Promise<{ run: RunHandle; resumed?: Recorded }> {
    const unfinished = past.filter(({ record }) => record.outcome === "running");
    const resumed = item.status === "running" ? unfinished[0] : undefined;
    for (const { record } of unfinished) {
      if (record.id !== resumed?.record.id) await (await runlog.open(record.id)).finish("aborted");
    }
    const recipe = item.type === "story" ? config.run.recipe : undefined;
    const label = overridesLabel(session.opts.overrides);
    if (resumed) {
      const run = await runlog.open(resumed.record.id);
      await run.update({ config, recipe, ...(label && { label }) });
      return { run, resumed };
    }
    return {
      run: await runlog.start({ kind: "run", project: item.project, itemId: item.id, recipe, label, config }),
    };
  }

  /** Runs `body`, which may return a detail for the summary, and turns however it ends into a status, a run outcome and a summary. */
  async function conduct(
    session: Session,
    run: RunHandle,
    tracker: Tracker,
    body: () => Promise<string | undefined>,
  ): Promise<RunSummary> {
    const runId = run.record.id;
    const itemId = tracker.item.id;
    const unsubscribe = run.subscribe((event) => emit(session, { type: "run-event", runId, event }));
    emit(session, { type: "run-started", runId, itemId });

    const handBack = (reason: NeedsYou["reason"], detail: string) =>
      tracker.transition("needs-you", detail, { reason, detail, runId });
    let outcome: Exclude<RunOutcome, "running"> = "done";
    let detail: string | undefined;
    try {
      try {
        detail = await body();
      } catch (error) {
        const why = error instanceof Stop ? error.why : undefined;
        if (why?.kind === "aborted") {
          outcome = "aborted";
          detail = "Stopped. The work so far is kept, and the next run continues from it.";
          await tracker.transition("ready", detail);
        } else if (why?.kind === "dropped") {
          outcome = "aborted";
          detail = "The item was dropped.";
        } else if (why) {
          outcome = "needs-you";
          detail = why.detail;
          await handBack(why.reason, detail);
        } else {
          outcome = "failed";
          detail = `The run failed unexpectedly: ${messageOf(error)}\n\nThe work so far is kept. Fix the cause, then retry.`;
          await log(run, `Error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
          await handBack("agent-error", detail);
        }
      }
    } catch (error) {
      outcome = "failed";
      detail = messageOf(error);
    }
    await run.finish(outcome);
    unsubscribe();
    emit(session, { type: "run-finished", runId, itemId, outcome });
    const { prUrl, branch } = run.record;
    return { runId, itemId, outcome, prUrl, branch, detail };
  }

  async function workContext(
    session: Session,
    run: RunHandle,
    tracker: Tracker,
    project: Project,
    config: Config,
    epic?: Item,
  ): Promise<WorkContext> {
    const { signal } = session.opts;
    return {
      tracker,
      project,
      config,
      run,
      signal,
      epic,
      notes: await store.readContext(project.name),
      invoke: {
        prompts,
        backends,
        run,
        config,
        signal,
        onAgentEvent: (role, event) =>
          emit(session, { type: "agent-event", runId: run.record.id, itemId: tracker.item.id, role, event }),
      },
      onUsageLimit: () => {
        session.limited = true;
      },
    };
  }

  /** Last look before work leaves its worktree. */
  async function confirmLanding(ctx: WorkContext): Promise<void> {
    throwIfAborted(ctx.signal);
    if (await ctx.tracker.dropped()) throw new Stop({ kind: "dropped" });
  }

  /** Published work waits for the user to merge it; everything else is finished. */
  async function complete(ctx: WorkContext, review: string | undefined): Promise<void> {
    if (review === undefined) return ctx.tracker.transition("done");
    await marks.inReview(ctx.run);
    await ctx.tracker.transition("needs-you", review, {
      reason: "review",
      detail: review,
      runId: ctx.run.record.id,
    });
  }

  /** The work is safe elsewhere by now, so a failure here is only worth a log line. */
  async function cleanUp(run: RunHandle, task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (error) {
      await log(run, `Could not clean up: ${messageOf(error)}`);
    }
  }

  // ── stories ──

  async function runStory(storyId: string, session: Session, opened?: Workspace): Promise<RunSummary> {
    return exclusively(await store.requireItem(storyId), async (item) => {
      const project = await requireProject(item.project);
      const checkout = await findCheckout(store, item.project, session.opts.checkout);
      const config = await resolveConfig(item.id, item.project, session.opts.overrides);
      const recipe = findRecipe(config);
      const epic = item.parent ? await store.requireItem(item.parent) : undefined;
      if (epic?.status === "done" || epic?.status === "dropped") {
        throw new LoomError("invalid", `"${item.title}" (${item.id}) belongs to an epic that is ${epic.status}`);
      }

      const past = await history(item);
      const { run, resumed } = await openRun(item, past, config, session);
      const tracker = trackItem(store, run, item);
      return conduct(session, run, tracker, async () => {
        await tracker.transition("running");
        const ctx = await workContext(session, run, tracker, project, config, epic);
        const integration = epic && (opened ?? (await openIntegration(ctx, checkout, epic, session)));
        const ws = await openWorkspace(store, checkout, project, config, item.id, {
          baseRef: integration && `refs/heads/${integration.branch}`,
          baseSha: resumed?.record.baseSha,
        });
        if (ws.warning) await log(run, ws.warning);
        await run.update({ branch: ws.branch, baseSha: ws.baseSha });

        const start = ws.reused ? chooseStart(past, item.id, item.notes) : ({ kind: "fresh" } as const);
        if (ws.reused) {
          await new Git(ws.dir).abortMerge();
          await log(run, `Continuing on the existing branch ${ws.branch} (${start.kind}).`);
        }
        if (start.kind !== "land") {
          const result = await recipe({
            ...ctx,
            workspace: ws,
            start,
            workerRounds: ws.reused && resumed ? readProgress(resumed.events, item.id).workerRounds : 0,
            scratch: (name) =>
              openScratch(store, checkout, item.project, `${item.id}-${name}`, `${ws.branch}-try-${name}`, ws.baseSha),
          });
          if (result.outcome === "needs-you") throw needsYou(result.reason, result.detail);
        }
        await marks.accepted(run);

        await confirmLanding(ctx);
        let review: string | undefined;
        if (epic && integration) {
          await withLock(mergeLock(store, epic), () => integrate(ctx, ws, integration, epic));
          await run.update({ headSha: await new Git(ws.dir).head() });
        } else {
          review = await publish(ctx, ws);
        }
        await complete(ctx, review);
        // A merged branch is contained in the epic's; a published one stays for the user.
        await cleanUp(run, () =>
          removeItemWorktree(store, checkout, item, { deleteBranch: integration && ws.branch }),
        );
        return review;
      });
    });
  }

  // ── epics ──

  /** The epic's integration branch and worktree, created on first use. */
  async function openIntegration(ctx: WorkContext, checkout: Git, epic: Item, session: Session): Promise<Workspace> {
    const config = await resolveConfig(epic.id, epic.project, session.opts.overrides);
    const ws = await withLock(mergeLock(store, epic), () =>
      openWorkspace(store, checkout, ctx.project, config, epic.id),
    );
    if (ws.warning) await log(ctx.run, ws.warning);
    return ws;
  }

  /** Run the epic's stories until none can be started and none is in flight. */
  async function runStories(
    epic: Item,
    integration: Workspace,
    run: RunHandle,
    session: Session,
    concurrency: number,
  ): Promise<string[]> {
    const inFlight = new Map<string, Promise<void>>();
    /** Stories that came back without a result; starting them again would loop. */
    const stuck = new Set<string>();
    const problems: string[] = [];

    const launch = async (story: Item) => {
      try {
        const summary = await runStory(story.id, session, integration);
        await log(run, `"${story.title}" ended ${summary.outcome} (run ${summary.runId}).`);
      } catch (error) {
        problems.push(`- "${story.title}": ${messageOf(error)}`);
        await log(run, `"${story.title}" could not be run: ${messageOf(error)}`);
      }
      const status = (await store.getItem(story.id))?.status;
      if (status === "ready" || status === "running") stuck.add(story.id);
    };

    for (;;) {
      if (!session.limited && !session.opts.signal?.aborted) {
        const interrupted = (await store.children(epic.id)).filter((story) => story.status === "running");
        const ready = await store.ready({ parent: epic.id, type: "story" });
        for (const story of [...interrupted, ...ready]) {
          if (inFlight.size >= concurrency) break;
          if (inFlight.has(story.id) || stuck.has(story.id)) continue;
          await log(run, `Starting "${story.title}".`);
          inFlight.set(
            story.id,
            launch(story).finally(() => inFlight.delete(story.id)),
          );
        }
      }
      if (inFlight.size === 0) return problems;
      await Promise.race(inFlight.values());
    }
  }

  async function runEpic(epicId: string, session: Session): Promise<RunSummary> {
    return exclusively(await store.requireItem(epicId), async (epic) => {
      const project = await requireProject(epic.project);
      const checkout = await findCheckout(store, epic.project, session.opts.checkout);
      const config = await resolveConfig(epic.id, epic.project, session.opts.overrides);
      const past = await history(epic);
      const { run } = await openRun(epic, past, config, session);
      const tracker = trackItem(store, run, epic);
      return conduct(session, run, tracker, async () => {
        await tracker.transition("running");
        const ctx = await workContext(session, run, tracker, project, config);
        const ws = await openIntegration(ctx, checkout, epic, session);
        await run.update({ branch: ws.branch, baseSha: ws.baseSha });

        const problems = await runStories(epic, ws, run, session, config.run.concurrency);
        throwIfAborted(session.opts.signal);
        const stories = await store.children(epic.id);
        const open = stories.filter((story) => story.status !== "done" && story.status !== "dropped");
        if (open.length > 0) throw unfinished(open, problems, session.limited);

        const requested = reviewNotes(past, epic.id, epic.notes);
        const review = await withLock(mergeLock(store, epic), async () => {
          await tidyIntegration(ctx, ws, epic);
          const done = stories.filter((story) => story.status === "done");
          if (requested) await reviseEpic(ctx, ws, requested);
          await validateEpic(ctx, ws, done);
          await confirmLanding(ctx);
          return publish(ctx, ws, done);
        });
        await complete(ctx, review);
        await cleanUp(run, async () => {
          for (const item of [...stories, epic]) await removeItemWorktree(store, checkout, item);
        });
        return review;
      });
    });
  }

  function unfinished(open: Item[], problems: string[], limited: boolean): Stop {
    const lines = open.map((story) => {
      const why = story.needsYou?.detail.split("\n")[0];
      return `- "${story.title}" is ${story.status}${why ? `: ${why}` : ""}`;
    });
    const list = [lines.join("\n"), problems.length > 0 && `Could not be run:\n${problems.join("\n")}`]
      .filter(Boolean)
      .join("\n\n");
    if (limited) {
      return needsYou(
        "usage-limit",
        `The usage limit was reached, so no more stories were started. Everything finished so far is kept. Unfinished:\n\n${list}\n\nWhen the limit has reset, retry the stories that wait for you, then this epic.`,
      );
    }
    const waiting = open.find((story) => story.needsYou)?.needsYou?.reason;
    const unapproved = open.some((story) => story.status === "draft");
    return needsYou(
      waiting ?? (unapproved ? "plan-approval" : "agent-error"),
      `Nothing more can progress until these stories are resolved:\n\n${list}\n\nResolve them (approve, retry or drop), then retry this epic.`,
    );
  }

  /** One worker round on the integration branch for what the owner asked for in review. */
  async function reviseEpic(ctx: WorkContext, ws: Workspace, notes: string): Promise<void> {
    const round = await runWorker(ctx, ws, { notes });
    await noteWorkerRound(ctx, round);
    const unsettled = await settle(ctx, ws);
    if (unsettled) throw needsYou("criteria-unmet", unsettled.notes);
  }

  /** The epic's own checks and criteria, on the branch with every story merged. */
  async function validateEpic(ctx: WorkContext, ws: Workspace, stories: Item[]): Promise<void> {
    if ((await new Git(ws.dir).countCommits(ws.baseSha)) === 0) {
      throw needsYou("criteria-unmet", "There is nothing to deliver: no story of this epic changed anything.");
    }
    const fail = (notes: string) =>
      needsYou(
        "criteria-unmet",
        `Every story is finished, but the combined result does not pass. The branch \`${ws.branch}\` and its checkout are kept. Add a story that fixes this, or fix it on that branch, then retry the epic.\n\n${notes}`,
      );
    const checks = await runChecks(ctx, ws);
    await ctx.tracker.verdicts(checks.verdicts);
    if (checks.rejection) throw fail(checks.rejection.notes);
    const delivered = stories.map((story) => `- ${story.title}`).join("\n");
    const validation = await validate(ctx, ws, `The work was delivered as these stories:\n${delivered}`);
    await ctx.tracker.verdicts(validation.verdicts);
    if (validation.rejection) throw fail(validation.rejection.notes);
  }

  /** Items left "running" by a process that died. Stories of an epic are left to the epic if it can still run. */
  async function orphans(project: string | undefined): Promise<Item[]> {
    const running = await store.listItems({ project, status: "running" });
    const free = await Promise.all(
      running.map(async (item) => {
        const epic = item.parent ? await store.getItem(item.parent) : undefined;
        if (epic?.status === "running" || epic?.status === "ready") return false;
        return !(await isLocked(itemLock(store, item)));
      }),
    );
    return running.filter((_, i) => free[i]);
  }

  // ── public ──

  const runItem = async (item: Item, session: Session): Promise<RunSummary> => {
    await checkRunnable(item);
    return item.type === "epic" ? runEpic(item.id, session) : runStory(item.id, session);
  };

  return {
    async run(itemId, opts = {}) {
      return runItem(await store.requireItem(itemId), { opts, limited: false });
    },

    async drain(project, opts = {}) {
      const session: Session = { opts, limited: false };
      const summaries: RunSummary[] = [];
      const stuck = new Set<string>();
      while (!session.limited && !opts.signal?.aborted) {
        // One at a time and re-read after each, since every result can make other items ready.
        const ready = (await store.ready({ project })).filter((item) => item.type === "epic" || !item.parent);
        const next = [...(await orphans(project)), ...ready].find((item) => !stuck.has(item.id));
        if (!next) break;
        try {
          summaries.push(await runItem(next, session));
        } catch (error) {
          // It could not even start (no checkout, bad config); other items still can.
          summaries.push({ runId: "", itemId: next.id, outcome: "failed", detail: messageOf(error) });
        }
        const status = (await store.getItem(next.id))?.status;
        if (status === "ready" || status === "running") stuck.add(next.id);
      }
      return summaries;
    },

    async replay(runId, opts = {}) {
      const original = await runlog.get(runId);
      if (!original) throw new LoomError("not-found", `run not found: ${runId}`);
      const { record } = original;
      if (record.outcome === "running") throw new LoomError("invalid", `run ${runId} has not finished`);
      const item = record.itemId ? await store.requireItem(record.itemId) : undefined;
      if (!item || item.type !== "story" || !record.baseSha) {
        throw new LoomError("invalid", `run ${runId} cannot be replayed: only runs of a story that got a branch can`);
      }
      const session: Session = { opts, limited: false };
      const project = await requireProject(item.project);
      const checkout = await findCheckout(store, item.project, opts.checkout);
      const baseSha = await checkout.commit(record.baseSha);
      if (!baseSha) throw new LoomError("git", `commit ${record.baseSha} is not in ${checkout.dir} any more`);
      // Built on the original run's snapshot, so that the overrides are the only difference.
      const config = mergeConfig([
        { source: `run ${runId}`, values: record.config },
        { source: "cli", values: opts.overrides ?? {} },
      ]);
      const recipe = findRecipe(config);
      const epic = item.parent ? await store.getItem(item.parent) : undefined;

      const run = await runlog.start({
        kind: "eval",
        project: item.project,
        itemId: item.id,
        recipe: config.run.recipe,
        evalOf: runId,
        label: overridesLabel(opts.overrides),
        config,
        baseSha,
      });
      const tracker = trackCopy(run, item);
      return conduct(session, run, tracker, async () => {
        const ctx = await workContext(session, run, tracker, project, config, epic);
        const name = `eval-${run.record.id}`;
        const ws = await openScratch(store, checkout, item.project, name, name, baseSha);
        try {
          const result = await recipe({
            ...ctx,
            workspace: ws,
            start: { kind: "fresh" },
            workerRounds: 0,
            scratch: (suffix) =>
              openScratch(store, checkout, item.project, `${name}-${suffix}`, `${name}-${suffix}`, baseSha),
          });
          if (result.outcome === "needs-you") throw needsYou(result.reason, result.detail);
        } finally {
          await run.update({ headSha: await new Git(ws.dir).head().catch(() => undefined) });
          await cleanUp(run, ws.remove);
        }
        return undefined;
      });
    },
  };
}
