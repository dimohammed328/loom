/** `groom` and `run`: the commands that start agents. */
import type { Command } from "commander";
import { parseSet } from "../config/index.ts";
import { plannerVars } from "../planning.ts";
import { LoomError, type App, type RunOptions, type RunSummary } from "../core/types.ts";
import type { Context } from "./context.ts";
import { inReview, table } from "./format.ts";
import { progressPrinter } from "./progress.ts";

async function groom(ctx: Context, command: Command, words: string[]): Promise<void> {
  const app = await ctx.app(command);
  const project = await ctx.currentProject(app, command.optsWithGlobals().project);
  const config = await app.resolveConfig(undefined, project.name);
  const planner = config.roles.planner;
  if (planner.backend !== "claude") {
    throw new LoomError("config", `terminal grooming needs the claude backend, not "${planner.backend}"`);
  }
  const prompt = await app.prompts.render(planner.prompt, await plannerVars(app, project.name, config, "cli"));

  // The interactive session uses the signed-in plan, and `loom apply` must reach this store.
  const env: Record<string, string | undefined> = { ...ctx.env, LOOM_DIR: app.store.root };
  delete env.ANTHROPIC_API_KEY;
  const text = words.join(" ").trim();
  const args = ["claude", "--model", planner.model, "--effort", planner.effort];
  args.push("--append-system-prompt", `${prompt.text.trimEnd()}\n`);
  if (text) args.push("--", text);
  ctx.exitCode = await ctx.spawn(args, env);
}

function onSigint(ctx: Context, handler: () => void): () => void {
  if (ctx.io.onSigint) return ctx.io.onSigint(handler);
  process.on("SIGINT", handler);
  return () => {
    process.off("SIGINT", handler);
  };
}

async function run(ctx: Context, command: Command, id: string | undefined): Promise<void> {
  const opts = command.optsWithGlobals();
  const pairs: string[] = [...opts.set];
  if (opts.recipe !== undefined) pairs.push(`run.recipe=${opts.recipe}`);
  const overrides = parseSet(pairs);
  if (id !== undefined && opts.project !== undefined) {
    throw new LoomError("invalid", "--project only applies when draining the queue (no id)");
  }

  const app = await ctx.app(command);
  let project: string | undefined;
  if (id === undefined) {
    try {
      project = (await ctx.currentProject(app, opts.project)).name;
    } catch (error) {
      // Outside a known repo, drain every project.
      if (opts.project !== undefined || !(error instanceof LoomError) || error.code !== "not-found") throw error;
    }
    ctx.print(`draining the ready queue (${project ? `project ${project}` : "all projects"})`);
  }

  const abort = new AbortController();
  const unsubscribe = onSigint(ctx, () => {
    if (abort.signal.aborted) return (ctx.io.exit ?? process.exit)(130);
    ctx.warn("aborting; press Ctrl-C again to exit immediately");
    abort.abort();
  });
  const options: RunOptions = { overrides, signal: abort.signal, onEvent: progressPrinter((line) => ctx.print(line)) };

  let summaries: RunSummary[];
  try {
    summaries = id === undefined ? await app.driver.drain(project, options) : [await app.driver.run(id, options)];
  } finally {
    unsubscribe();
  }

  if (summaries.length) {
    ctx.print();
    const rows = summaries.map((s) => [s.itemId, s.outcome, s.prUrl ?? s.branch ?? "", s.detail?.split("\n")[0] ?? ""]);
    for (const line of table(rows)) ctx.print(line);
    if (summaries.some((s) => s.outcome !== "done")) ctx.exitCode = 1;
  } else {
    ctx.print("nothing ready to run");
  }
  if (id === undefined) await printInReview(ctx, app, project);
}

async function printInReview(ctx: Context, app: App, project: string | undefined): Promise<void> {
  const items = (await app.store.listItems({ project, status: "needs-you" })).filter(inReview);
  if (!items.length) return;
  ctx.print("\nin review:");
  const rows = items.map((item) => [item.id, item.title, item.prUrl ?? item.branch ?? ""]);
  for (const line of table(rows)) ctx.print(`  ${line}`);
}

const collect = (value: string, previous: string[]) => [...previous, value];

export function registerRunCommands(program: Command, ctx: Context): void {
  program
    .command("groom [text...]")
    .description("interactive planning session with claude in this repo")
    .option("--project <name>", "project (default: from cwd)")
    .action((words: string[], _opts, command: Command) => groom(ctx, command, words));

  program
    .command("run [id]")
    .description("run one item, or drain the ready queue")
    .option("--set <key=value>", "override a config value (repeatable)", collect, [])
    .option("--recipe <name>", "shorthand for --set run.recipe=<name>")
    .option("--project <name>", "project to drain (default: from cwd, else all)")
    .action((id: string | undefined, _opts, command: Command) => run(ctx, command, id));
}
