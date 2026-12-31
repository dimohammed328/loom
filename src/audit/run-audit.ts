/** An auditor agent reads the history and writes up what it finds. */
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { AUDITOR_REPORT_SCHEMA, type AuditorReport } from "../core/schemas.ts";
import { type AgentEvent, type App, type Config, type DeepPartial, type HostTool, LoomError } from "../core/types.ts";
import type { invokeRole } from "../driver/index.ts";
import { RUNLOG_SCHEMA_DOC } from "./schema-doc.ts";

export const MAX_ROWS = 200;
export const MAX_QUERY_CHARS = 40_000;
const MAX_CELL_CHARS = 4_000;
export const DEFAULT_TRANSCRIPT_CHARS = 60_000;

const DEFAULT_FOCUS = "No particular focus this time: look across the whole history for whatever matters most.";

/** Rows as JSON, cut down to what an agent can usefully read, with a note saying so. */
function renderRows(rows: Record<string, unknown>[]): string {
  let cutCells = false;
  const kept: string[] = [];
  let size = 0;
  for (const row of rows.slice(0, MAX_ROWS)) {
    const json = JSON.stringify(row, (_key, value) => {
      if (typeof value !== "string" || value.length <= MAX_CELL_CHARS) return value;
      cutCells = true;
      return `${value.slice(0, MAX_CELL_CHARS)}… [${value.length - MAX_CELL_CHARS} more characters]`;
    });
    if (size + json.length > MAX_QUERY_CHARS) break;
    size += json.length + 2;
    kept.push(json);
  }
  const notes: string[] = [];
  if (kept.length < rows.length) {
    notes.push(`showing ${kept.length} of ${rows.length} rows; narrow the query, select fewer columns, or aggregate`);
  }
  if (cutCells) notes.push("long values were shortened; use substr() to read other parts");
  const body = `[${kept.join(",\n")}]`;
  return notes.length ? `${body}\n[truncated: ${notes.join("; ")}]` : body;
}

function middleTruncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil(max / 2);
  return `${text.slice(0, head)}\n[… ${text.length - max} characters omitted …]\n${text.slice(text.length - (max - head))}`;
}

function auditTools(app: App): HostTool[] {
  return [
    {
      name: "query_runs",
      description: "Run one read-only SQL (SQLite) SELECT or WITH query over the recorded run history. Returns JSON rows.",
      inputSchema: {
        type: "object",
        properties: { sql: { type: "string" } },
        required: ["sql"],
        additionalProperties: false,
      },
      async execute(args) {
        const { sql } = (args ?? {}) as { sql?: unknown };
        if (typeof sql !== "string") return "Error: `sql` must be a string";
        try {
          return renderRows(await app.runlog.query(sql));
        } catch (error) {
          return `Error: ${(error as Error).message}`;
        }
      },
    },
    {
      name: "read_transcript",
      description: "Read the raw transcript of one agent call. Long transcripts have their middle cut out.",
      inputSchema: {
        type: "object",
        properties: {
          run_id: { type: "string" },
          invocation_id: { type: "string" },
          max_chars: { type: "integer", description: `Default ${DEFAULT_TRANSCRIPT_CHARS}.` },
        },
        required: ["run_id", "invocation_id"],
        additionalProperties: false,
      },
      async execute(args) {
        const { run_id, invocation_id, max_chars } = (args ?? {}) as Record<string, unknown>;
        if (typeof run_id !== "string" || typeof invocation_id !== "string") {
          return "Error: `run_id` and `invocation_id` must be strings";
        }
        const max = typeof max_chars === "number" && max_chars >= 1 ? Math.floor(max_chars) : DEFAULT_TRANSCRIPT_CHARS;
        try {
          const text = await app.runlog.readTranscript(run_id, invocation_id);
          if (text === undefined) return `Error: no transcript for invocation "${invocation_id}" of run "${run_id}"`;
          return middleTruncate(text, max);
        } catch (error) {
          return `Error: ${(error as Error).message}`;
        }
      },
    },
  ];
}

const SEVERITY = { high: 0, medium: 1, low: 2 } as const;

function isReport(value: unknown): value is AuditorReport {
  const report = value as AuditorReport | undefined;
  return typeof report?.summary === "string" && Array.isArray(report.findings) && Array.isArray(report.comparisons);
}

function renderReport(report: AuditorReport, heading: string): string {
  const lines = [`# ${heading}`, "", "## Summary", "", report.summary.trim(), "", "## Findings", ""];
  const findings = [...report.findings].sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  if (!findings.length) lines.push("(none)", "");
  for (const finding of findings) {
    lines.push(
      `### [${finding.severity}] ${finding.title}`,
      "",
      `**Evidence:** ${finding.evidence}`,
      "",
      `**Cause:** ${finding.cause}`,
      "",
      `**Recommendation:** ${finding.recommendation}`,
      "",
    );
  }
  lines.push("## Comparisons", "");
  if (!report.comparisons.length) lines.push("(none)", "");
  for (const comparison of report.comparisons) {
    lines.push(`### ${comparison.title}`, "", comparison.numbers, "", `**Confidence:** ${comparison.confidence}`, "");
  }
  return lines.join("\n");
}

export async function runAudit(
  app: App,
  project: string,
  opts: {
    focus?: string;
    overrides?: DeepPartial<Config>;
    onEvent?: (e: AgentEvent) => void;
    invoke?: typeof invokeRole;
  } = {},
): Promise<{ runId: string; path: string; report: AuditorReport }> {
  if (!(await app.store.getProject(project))) throw new LoomError("not-found", `no project named "${project}"`);
  const invoke = opts.invoke ?? (await import("../driver/index.ts")).invokeRole;
  const config = await app.resolveConfig(undefined, project, opts.overrides);
  const focus = opts.focus?.trim();
  const run = await app.runlog.start({ kind: "audit", project, config, label: focus || undefined });

  try {
    const { result } = await invoke(
      {
        prompts: app.prompts,
        backends: app.backends,
        run,
        config,
        cwd: app.store.root,
        onAgentEvent: opts.onEvent && ((_role, event) => opts.onEvent!(event)),
      },
      "auditor",
      { project, schema: RUNLOG_SCHEMA_DOC, focus: focus || DEFAULT_FOCUS },
      { access: "read-only", outputSchema: AUDITOR_REPORT_SCHEMA, tools: auditTools(app) },
    );
    if (!result.ok) {
      throw new LoomError("backend", `auditor failed: ${result.error?.message ?? "no reason given"}`);
    }
    const report = result.output;
    if (!isReport(report)) throw new LoomError("backend", "auditor returned no usable report");

    const date = run.record.startedAt.slice(0, 10);
    const dir = join(app.store.projectDir(project), "audits");
    const path = join(dir, `${date}-${run.record.id}.md`);
    await mkdir(dir, { recursive: true });
    await Bun.write(`${path}.tmp`, renderReport(report, `Audit of ${project}, ${date}`));
    await rename(`${path}.tmp`, path);
    await run.finish("done");
    return { runId: run.record.id, path, report };
  } catch (error) {
    await run.finish("failed");
    throw error;
  }
}
