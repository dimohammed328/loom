/** Gets accepted work out of its worktree: into the epic's branch, or to origin as a pull request. */
import { RESOLVER_REPORT_SCHEMA } from "../core/schemas.ts";
import type { Item, ResolverReport } from "../core/types.ts";
import { callAgent, type WorkContext, type Workspace } from "./context.ts";
import { Git } from "./git.ts";
import { log, marks } from "./progress.ts";
import { runChecks, settle } from "./steps.ts";
import { needsYou } from "./stop.ts";
import { pullRequestBody, subject, textOrNone } from "./text.ts";

/** Leave no half-finished merge behind, and keep changes made by hand. */
export async function tidyIntegration(ctx: WorkContext, integration: Workspace, epic: Item): Promise<void> {
  const git = new Git(integration.dir);
  await git.abortMerge();
  const committed = await git.commitAll(subject(epic.title));
  if (typeof committed === "object") {
    throw needsYou(
      "merge-conflict",
      `The integration branch has uncommitted changes that could not be committed:\n\n${committed.failed}`,
    );
  }
}

/** Merge a story into its epic's integration branch. The caller holds the epic's merge lock. */
export async function integrate(ctx: WorkContext, story: Workspace, integration: Workspace, epic: Item): Promise<void> {
  await tidyIntegration(ctx, integration, epic);
  const target = new Git(integration.dir);
  const message = `Merge: ${subject(ctx.tracker.item.title)}`;
  const branch = `refs/heads/${story.branch}`;

  // Already merged by a run that was killed before it could say so.
  if (await target.isAncestor(branch, "HEAD")) return;

  let result = await target.merge(branch, message);
  if (result.status === "conflict") {
    await target.abortMerge();
    await log(ctx.run, `Merging conflicts in ${result.files.join(", ")}; resolving.`);
    await resolveConflict(ctx, story, integration);
    result = await target.merge(branch, message);
    if (result.status === "conflict") await target.abortMerge();
  }
  if (result.status !== "merged") {
    const why = result.status === "conflict" ? `conflicts in ${result.files.join(", ")}` : result.message;
    throw needsYou("merge-conflict", `This work passed, but merging it with the other finished stories failed: ${why}`);
  }
  await log(ctx.run, `Merged into ${integration.branch}.`);
}

/** Merge the integration branch into the story's branch, with the resolver's help, and check the result. */
async function resolveConflict(ctx: WorkContext, story: Workspace, integration: Workspace): Promise<void> {
  const git = new Git(story.dir);
  const { item } = ctx.tracker;
  const tip = (await git.commit(`refs/heads/${integration.branch}`))!;
  const message = `Merge branch '${integration.branch}' into ${story.branch}`;
  const started = await git.merge(`refs/heads/${integration.branch}`, message);
  if (started.status === "error") {
    throw needsYou("merge-conflict", `Merging the other finished stories into this branch failed: ${started.message}`);
  }
  if (started.status === "conflict") {
    const { files } = started;
    let report: ResolverReport;
    try {
      const { result } = await callAgent(ctx, "resolver", story.dir, {
        outputSchema: RESOLVER_REPORT_SCHEMA,
        vars: {
          title: item.title,
          body: textOrNone(item.body),
          integration_branch: integration.branch,
          conflicts: files.map((file) => `- ${file}`).join("\n"),
          context: textOrNone(ctx.notes),
        },
      });
      report = result.output as ResolverReport;
    } catch (error) {
      await git.abortMerge();
      throw error;
    }

    const marked = await git.filesWithMarkers(files);
    // The resolver may not have been able to commit from its sandbox.
    const committed = report.resolved && marked.length === 0 ? await git.commitAll(message) : "nothing";
    const finished = !(await git.mergeInProgress()) && (await git.isAncestor(tip, `refs/heads/${story.branch}`));
    if (!report.resolved || marked.length > 0 || typeof committed === "object" || !finished) {
      await git.abortMerge();
      const why = [
        report.summary,
        marked.length > 0 && `Conflict markers were left in ${marked.join(", ")}.`,
        typeof committed === "object" && `Committing the merge failed: ${committed.failed}`,
      ].filter(Boolean);
      throw needsYou(
        "merge-conflict",
        `This work passed, but it conflicts with other finished stories (branch \`${integration.branch}\`) in ${files.join(", ")}, and the conflict was not resolved.\n\n${why.join("\n\n")}\n\nThe branch and its checkout are kept. Add a note saying how the two should fit together, then retry.`,
      );
    }
    await ctx.tracker.note("driver", `Resolved a merge conflict in ${files.join(", ")}.\n\n${report.summary}`);
  }

  const unsettled = await settle(ctx, story);
  const checks = unsettled ? undefined : await runChecks(ctx, story);
  if (checks) await ctx.tracker.verdicts(checks.verdicts);
  const rejection = unsettled ?? checks?.rejection;
  if (rejection) {
    throw needsYou(
      "checks-failing",
      `This work passed on its own, but not after merging the other finished stories into it. The merged state is on its branch; retry to have it fixed.\n\n${rejection.notes}`,
    );
  }
}

/**
 * Push the branch and open a pull request, as far as `git.finalize` asks for.
 * Returns what the user now has to merge, or undefined when there is nothing to wait for.
 */
export async function publish(ctx: WorkContext, ws: Workspace, stories: Item[] = []): Promise<string | undefined> {
  const git = new Git(ws.dir);
  const { finalize, draftPr } = ctx.config.git;
  await ctx.run.update({ headSha: await git.head() });
  if (finalize === "none") return undefined;

  const merged = "It becomes done when that is merged.";
  if (!(await git.hasOrigin())) {
    return `Ready for review on the local branch \`${ws.branch}\` (the repository has no origin remote). ${merged}`;
  }
  const fail = async (what: string, why: string) => {
    await marks.publishFailed(ctx.run, why);
    return needsYou(
      "publish-failed",
      `The work passed, but ${what}. Fix the cause, then retry; nothing will be redone.\n\n${why}`,
    );
  };
  const rejected = await git.push(ws.branch);
  if (rejected) throw await fail(`pushing the branch \`${ws.branch}\` failed`, rejected);
  if (finalize === "push") return `Ready for review on the pushed branch \`${ws.branch}\`. ${merged}`;

  const { item } = ctx.tracker;
  const pr = await git.ensurePr({
    title: subject(item.title),
    body: pullRequestBody(item, stories),
    base: ctx.project.defaultBranch,
    head: ws.branch,
    draft: draftPr,
  });
  if ("failed" in pr) {
    throw await fail(`no pull request could be opened for the pushed branch \`${ws.branch}\``, pr.failed);
  }
  await ctx.tracker.published(pr.url);
  await ctx.run.update({ prUrl: pr.url });
  return `Ready for review: ${pr.url}\n\n${merged}`;
}
