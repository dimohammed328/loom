import { describe, expect, test } from "bun:test";
import type { AuditorReport } from "../core/schemas.ts";
import { AUDITOR_REPORT_SCHEMA } from "../core/schemas.ts";
import type { AgentResult, HostTool } from "../core/types.ts";
import type { invokeRole } from "../driver/index.ts";
import { RUNLOG_SCHEMA_DOC, runAudit } from "./index.ts";
import { addRun, call, useApp } from "./testing.ts";

const report: AuditorReport = {
  summary: "Criteria are vague.",
  findings: [
    { title: "Minor", severity: "low", evidence: "r1", cause: "c-low", recommendation: "do low" },
    { title: "Major", severity: "high", evidence: "r2", cause: "c-high", recommendation: "do high" },
    { title: "Middle", severity: "medium", evidence: "r3", cause: "c-mid", recommendation: "do mid" },
  ],
  comparisons: [{ title: "Opus vs Sonnet", numbers: "3/4 vs 1/4", confidence: "low: 4 runs" }],
};

type Invoke = typeof invokeRole;

/** A stand-in for invokeRole that records its arguments and lets the test act as the agent. */
function stubInvoke(result: Partial<AgentResult>, act?: (tools: Record<string, HostTool>) => Promise<void>) {
  const seen = {} as { ctx: Parameters<Invoke>[0]; role: string; vars: Record<string, string>; opts: Parameters<Invoke>[3] };
  const invoke = (async (ctx, role, vars, opts) => {
    Object.assign(seen, { ctx, role, vars, opts });
    // The real template must be satisfied by these variables.
    await ctx.prompts.render("auditor", vars);
    await act?.(Object.fromEntries((opts.tools ?? []).map((tool) => [tool.name, tool])));
    ctx.onAgentEvent?.(role, { type: "text", text: "working" });
    return { record: {}, result: { ok: true, text: "", usage: {}, durationMs: 1, ...result } };
  }) as Invoke;
  return { invoke, seen };
}

describe("runAudit", () => {
  const app = useApp();

  test("invokes the auditor read-only and writes the report", async () => {
    const { invoke, seen } = stubInvoke({ output: report });
    const events: string[] = [];
    const audit = await runAudit(app(), "demo", { invoke, onEvent: (e) => events.push(e.type) });

    expect(seen.role).toBe("auditor");
    expect(seen.ctx.cwd).toBe(app().store.root);
    expect(seen.opts).toMatchObject({ access: "read-only", outputSchema: AUDITOR_REPORT_SCHEMA });
    expect(seen.vars.schema).toBe(RUNLOG_SCHEMA_DOC);
    expect(seen.vars.focus).toContain("No particular focus");
    expect(events).toEqual(["text"]);

    const run = (await app().runlog.get(audit.runId))!.record;
    expect(run).toMatchObject({ kind: "audit", project: "demo", outcome: "done" });
    expect(audit.path).toBe(
      `${app().store.projectDir("demo")}/audits/${run.startedAt.slice(0, 10)}-${audit.runId}.md`,
    );
    const text = await Bun.file(audit.path).text();
    expect(text).toContain("Criteria are vague.");
    const order = ["## Summary", "[high] Major", "[medium] Middle", "[low] Minor", "## Comparisons", "low: 4 runs"];
    const positions = order.map((s) => text.indexOf(s));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(text).toContain("**Recommendation:** do high");
    expect(audit.report).toEqual(report);
  });

  test("passes the focus and config overrides through", async () => {
    const { invoke, seen } = stubInvoke({ output: report });
    await runAudit(app(), "demo", { invoke, focus: "flaky checks", overrides: { roles: { auditor: { model: "m" } } } });
    expect(seen.vars.focus).toBe("flaky checks");
    expect(seen.ctx.config.roles.auditor.model).toBe("m");
  });

  test("query_runs returns rows, returns SQL errors as text, and truncates", async () => {
    await addRun(app(), {}, [call("worker", { text: "x" })]);
    const answers: string[] = [];
    const { invoke } = stubInvoke({ output: report }, async (tools) => {
      const query = (sql: string) => tools.query_runs!.execute({ sql });
      const many = "with recursive n(i) as (select 1 union all select i+1 from n where i < 500) select i from n";
      answers.push(
        await query("select role, ok from invocations"),
        await query("select nope from runs"),
        await query("delete from runs"),
        await query(many),
        await query("select printf('%.*c', 9000, 'x') as big"),
        await query(many.replace("select i from n", "select printf('%.*c', 3000, 'x') as s from n")),
      );
    });
    await runAudit(app(), "demo", { invoke });
    const [rows, bad, write, many, cell, wide] = answers as [string, string, string, string, string, string];
    expect(JSON.parse(rows)).toEqual([{ role: "worker", ok: 1 }]);
    expect(bad).toStartWith("Error: query failed:");
    expect(write).toStartWith("Error: only SELECT");
    expect(many).toContain("showing 200 of 500 rows");
    expect(cell).toContain("5000 more characters");
    expect(wide).toMatch(/showing \d+ of 500 rows/);
    expect(wide.length).toBeLessThan(41_000);
  });

  test("read_transcript returns the text, middle-truncated", async () => {
    const run = await addRun(app(), { outcome: "running" });
    const transcript = run.openTranscript("1-worker");
    transcript.write({ start: "HEAD", filler: "x".repeat(100_000), end: "TAIL" });
    await transcript.close();

    const answers: string[] = [];
    const { invoke } = stubInvoke({ output: report }, async (tools) => {
      const read = (args: object) => tools.read_transcript!.execute({ run_id: run.record.id, ...args });
      answers.push(
        await read({ invocation_id: "1-worker" }),
        await read({ invocation_id: "1-worker", max_chars: 200 }),
        await read({ invocation_id: "9-nope" }),
      );
    });
    await runAudit(app(), "demo", { invoke });
    const [full, short, missing] = answers as [string, string, string];
    for (const text of [full, short]) {
      expect(text).toContain("HEAD");
      expect(text).toContain("TAIL");
      expect(text).toContain("characters omitted");
    }
    expect(full.length).toBeGreaterThan(60_000);
    expect(full.length).toBeLessThan(60_100);
    expect(short.length).toBeLessThan(300);
    expect(missing).toStartWith("Error: no transcript");
  });

  test.each([
    ["a failed call", stubInvoke({ ok: false, error: { kind: "timeout", message: "too slow" } }).invoke, /too slow/],
    ["a malformed report", stubInvoke({ output: { summary: 1 } }).invoke, /no usable report/],
    ["a thrown error", (() => Promise.reject(new Error("boom"))) as Invoke, /boom/],
  ])("%s marks the run failed", async (_name, invoke, expected) => {
    await expect(runAudit(app(), "demo", { invoke })).rejects.toThrow(expected);
    const [run] = await app().runlog.list({ kind: "audit" });
    expect(run!.outcome).toBe("failed");
  });

  test("an unknown project is not found", async () => {
    await expect(runAudit(app(), "nope", { invoke: stubInvoke({}).invoke })).rejects.toThrow(/no project/);
    expect(await app().runlog.list()).toEqual([]);
  });

  test("the schema doc matches the real tables", async () => {
    const documented = Object.fromEntries(
      [...RUNLOG_SCHEMA_DOC.matchAll(/^- `(\w+)\(([^)]*)\)`$/gm)].map((m) => [m[1]!, m[2]!.split(", ")]),
    );
    const tables = await app().runlog.query("select name from sqlite_master where type = 'table'");
    expect(Object.keys(documented).sort()).toEqual(tables.map((t) => t.name as string).sort());
    for (const [table, columns] of Object.entries(documented)) {
      const actual = await app().runlog.query(`select name from pragma_table_info('${table}')`);
      expect(columns).toEqual(actual.map((c) => c.name as string));
    }
  });
});
