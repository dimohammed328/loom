/** `runs`, `runs show` and `runs sql`. */
import { InvalidArgumentError, type Command } from "commander";
import { LoomError, type RunEvent, type RunRecord } from "../core/types.ts";
import type { Context } from "./context.ts";
import { table } from "./format.ts";
import { describeEvent } from "./progress.ts";

export function positiveInteger(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new InvalidArgumentError("expected a positive integer");
  return number;
}

function showRun(ctx: Context, record: RunRecord, events: RunEvent[]): void {
  const fields: [string, string | undefined][] = [
    ["run", record.id],
    ["kind", record.kind],
    ["project", record.project],
    ["item", record.itemId],
    ["outcome", record.outcome],
    ["recipe", record.recipe],
    ["eval of", record.evalOf],
    ["label", record.label],
    ["started", record.startedAt],
    ["ended", record.endedAt],
    ["base", record.baseSha],
    ["head", record.headSha],
    ["branch", record.branch],
    ["PR", record.prUrl],
  ];
  for (const line of table(fields.flatMap(([name, value]) => (value ? [[name, value]] : [])))) ctx.print(line);
  if (!events.length) return;
  ctx.print("\ntimeline:");
  const rows = events.map((event) => [
    String(event.seq),
    event.type === "invocation" ? event.startedAt : event.at,
    event.type === "invocation" ? `${describeEvent(event)}  [${event.id}]` : describeEvent(event),
  ]);
  for (const line of table(rows)) ctx.print(`  ${line}`);
}

const cell = (value: unknown) => (value === null || value === undefined ? "" : String(value).replace(/\s*\n\s*/g, " "));

export function registerRunLogCommands(program: Command, ctx: Context): void {
  const runs = program
    .command("runs")
    .description("list runs")
    .option("--item <id>", "runs of one item")
    .option("--project <name>", "runs of one project")
    .option("--limit <n>", "at most this many", positiveInteger)
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      if (opts.project !== undefined) await ctx.requireProject(app, opts.project);
      const records = await app.runlog.list({ project: opts.project, itemId: opts.item, limit: opts.limit });
      if (opts.json) return ctx.json(records);
      if (!records.length) return ctx.print("no runs");
      const rows = records.map((r) => [r.id, r.kind, r.outcome, r.project, r.itemId ?? "-", r.recipe ?? ""]);
      for (const line of table(rows)) ctx.print(line);
    });

  runs
    .command("show <run-id>")
    .description("one run and its timeline")
    .option("--transcript <invocation-id>", "print that invocation's raw transcript")
    .option("--json", "JSON output")
    .action(async (runId: string, _opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      const run = await app.runlog.get(runId);
      if (!run) throw new LoomError("not-found", `run not found: ${runId}`);
      if (opts.transcript !== undefined) {
        const transcript = await app.runlog.readTranscript(runId, opts.transcript);
        if (transcript === undefined) {
          throw new LoomError("not-found", `run ${runId} has no transcript for "${opts.transcript}"`);
        }
        return ctx.io.stdout(transcript);
      }
      if (opts.json) return ctx.json(run);
      showRun(ctx, run.record, run.events);
    });

  runs
    .command("sql <query>")
    .description("read-only SQL over the run log")
    .option("--json", "JSON output")
    .action(async (query: string, _opts, command: Command) => {
      const rows = await (await ctx.app(command)).runlog.query(query);
      if (command.optsWithGlobals().json) return ctx.json(rows);
      if (!rows.length) return ctx.print("(no rows)");
      const columns = Object.keys(rows[0]!);
      for (const line of table([columns, ...rows.map((row) => columns.map((c) => cell(row[c])))])) ctx.print(line);
    });
}
