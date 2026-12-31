/** `outcomes`, `audit`, `eval`, `doctor` and `serve`. */
import type { Command } from "commander";
import { parseSet } from "../config/index.ts";
import type { Context } from "./context.ts";
import { oneLine, table } from "./format.ts";
import { progressPrinter } from "./progress.ts";
import { positiveInteger } from "./runs.ts";

const collect = (value: string, previous: string[]) => [...previous, value];

/** Resolves on the first Ctrl-C or termination request; a second one kills the process. */
function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve();
    };
    process.on("SIGINT", done);
    process.on("SIGTERM", done);
  });
}

export function registerOpsCommands(program: Command, ctx: Context): void {
  program
    .command("outcomes")
    .description("record what happened to finished runs' pull requests")
    .option("--project <name>", "one project")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      if (opts.project !== undefined) await ctx.requireProject(app, opts.project);
      const updates = await (await ctx.audit()).collectOutcomes(app, opts.project);
      if (opts.json) return ctx.json(updates);
      const added = updates.filter((u) => u.added > 0);
      const done = updates.flatMap((u) => u.markedDone ?? []);
      if (!added.length && !done.length) return ctx.print("no new outcomes");
      const total = added.reduce((sum, u) => sum + u.added, 0);
      ctx.print(`added ${total} outcome${total === 1 ? "" : "s"}`);
      for (const line of table(added.map((u) => [u.runId, `+${u.added}`]))) ctx.print(`  ${line}`);
      for (const id of done) ctx.print(`done: ${id}  ${(await app.store.getItem(id))?.title ?? ""}`.trimEnd());
    });

  program
    .command("audit")
    .description("have the auditor review past runs")
    .option("--project <name>", "project (default: from cwd)")
    .option("--focus <text>", "what to look at")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      const { name } = await ctx.currentProject(app, opts.project);
      const result = await (await ctx.audit()).runAudit(app, name, {
        focus: opts.focus,
        onEvent: (event) => {
          if (event.type === "status") ctx.warn(event.message);
        },
      });
      if (opts.json) return ctx.json(result);
      ctx.print(result.report.summary);
      for (const finding of result.report.findings) {
        ctx.print(`\n[${finding.severity}] ${finding.title}`);
        ctx.print(`  ${oneLine(finding.recommendation, 200)}`);
      }
      ctx.print(`\nfull report: ${result.path} (run ${result.runId})`);
    });

  program
    .command("eval <run-id>")
    .description("replay a run with different settings and compare")
    .option("--set <key=value>", "override a config value (repeatable)", collect, [])
    .option("--json", "JSON output")
    .action(async (runId: string, _opts, command: Command) => {
      const opts = command.optsWithGlobals();
      const overrides = parseSet(opts.set);
      const app = await ctx.app(command);
      const audit = await ctx.audit();
      // Progress goes to stderr so that stdout holds only the comparison.
      const comparison = await audit.runEval(app, runId, overrides, {
        onEvent: progressPrinter((line) => ctx.warn(line)),
      });
      if (opts.json) return ctx.json(comparison);
      ctx.print(audit.formatEvalComparison(comparison).trimEnd());
    });

  program
    .command("doctor")
    .description("check that everything loom needs is in place")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const results = await (await ctx.audit()).doctor(await ctx.app(command));
      if (results.some((r) => !r.ok)) ctx.exitCode = 1;
      if (command.optsWithGlobals().json) return ctx.json(results);
      const rows = results.map((r) => [`${r.ok ? "✓" : "✗"} ${r.name}`, r.detail]);
      table(rows).forEach((line, i) => {
        ctx.print(line);
        const { ok, fix } = results[i]!;
        if (!ok && fix) ctx.print(`    fix: ${fix}`);
      });
    });

  program
    .command("serve")
    .description("web UI and driver host")
    .option("--port <port>", "port", positiveInteger, 4317)
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const server = await (await ctx.server()).startServer(app, { port: command.optsWithGlobals().port });
      ctx.print(server.url);
      await (ctx.io.waitForShutdown?.() ?? untilSignal());
      await server.stop();
    });
}
