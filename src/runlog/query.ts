/** Read-only SQL over the run log, using a throwaway in-memory database. */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { LoomError, type RunEvent, type RunRecord } from "../core/types.ts";

const SCHEMA = {
  runs: [
    "id", "kind", "project", "item_id", "recipe", "eval_of", "label", "started_at",
    "ended_at", "outcome", "base_sha", "head_sha", "branch", "pr_url", "config_json",
  ],
  invocations: [
    "id", "run_id", "seq INTEGER", "role", "attempt INTEGER", "backend", "model", "effort",
    "prompt_template", "prompt_hash", "ok INTEGER", "error_kind", "input_tokens INTEGER",
    "output_tokens INTEGER", "cost_usd REAL", "duration_ms INTEGER", "files INTEGER",
    "insertions INTEGER", "deletions INTEGER", "started_at",
  ],
  checks: ["run_id", "seq INTEGER", "name", "command", "exit_code INTEGER", "duration_ms INTEGER", "at"],
  verdicts: ["run_id", "seq INTEGER", "item_id", "criterion_id", "status", "evidence", "by", "at"],
  statuses: ["run_id", "seq INTEGER", "item_id", "from_status", "to_status", "detail", "at"],
  outcomes: ["run_id", "seq INTEGER", "kind", "detail", "at"],
} as const;

type Table = keyof typeof SCHEMA;
type Value = string | number | boolean | null | undefined;

export interface LoadedRun {
  record: RunRecord;
  events: RunEvent[];
}

/**
 * Index of the first character at or after `from` that is not whitespace or
 * inside a SQL comment.
 */
function skipTrivia(sql: string, from: number): number {
  const trivia = /(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/y;
  trivia.lastIndex = from;
  trivia.exec(sql);
  return trivia.lastIndex || from;
}

/** Throws unless `sql` is a single statement starting with SELECT or WITH. */
export function assertReadOnlySql(sql: string): void {
  if (!/^(select|with)\b/i.test(sql.slice(skipTrivia(sql, 0)))) {
    throw new LoomError("invalid", "only SELECT or WITH queries are allowed");
  }
  // Strings, quoted identifiers and comments are consumed whole so a ";" inside them is ignored.
  const token = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|;/g;
  for (const match of sql.matchAll(token)) {
    if (match[0] === ";" && skipTrivia(sql, match.index + 1) < sql.length) {
      throw new LoomError("invalid", "only a single statement is allowed");
    }
  }
}

function eventRow(event: RunEvent): [Table, Value[]] | undefined {
  switch (event.type) {
    case "invocation":
      return [
        "invocations",
        [
          event.id, event.runId, event.seq, event.role, event.attempt, event.backend, event.model,
          event.effort, event.promptTemplate, event.promptHash, event.ok, event.error?.kind,
          event.usage?.inputTokens, event.usage?.outputTokens, event.usage?.costUsd, event.durationMs,
          event.diffStat?.files, event.diffStat?.insertions, event.diffStat?.deletions, event.startedAt,
        ],
      ];
    case "check":
      return [
        "checks",
        [event.runId, event.seq, event.name, event.command, event.exitCode, event.durationMs, event.at],
      ];
    case "verdict":
      return [
        "verdicts",
        [
          event.runId, event.seq, event.itemId, event.criterionId, event.status, event.evidence,
          event.by, event.at,
        ],
      ];
    case "status":
      return [
        "statuses",
        [event.runId, event.seq, event.itemId, event.from, event.to, event.detail, event.at],
      ];
    case "outcome":
      return ["outcomes", [event.runId, event.seq, event.kind, event.detail, event.at]];
    default:
      return undefined;
  }
}

function runRow(run: RunRecord): Value[] {
  return [
    run.id, run.kind, run.project, run.itemId, run.recipe, run.evalOf, run.label, run.startedAt,
    run.endedAt, run.outcome, run.baseSha, run.headSha, run.branch, run.prUrl,
    JSON.stringify(run.config),
  ];
}

function populate(db: Database, runs: LoadedRun[]): void {
  const inserts = new Map<Table, ReturnType<Database["prepare"]>>();
  for (const [table, columns] of Object.entries(SCHEMA) as [Table, readonly string[]][]) {
    const defs = columns.map((column) => {
      const [name, type = "TEXT"] = column.split(" ");
      return `"${name}" ${type}`;
    });
    db.run(`CREATE TABLE ${table} (${defs.join(", ")})`);
    inserts.set(table, db.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(", ")})`));
  }
  const insert = (table: Table, row: Value[]) => {
    inserts.get(table)!.run(...row.map((value) => value ?? null));
  };
  db.transaction(() => {
    for (const { record, events } of runs) {
      insert("runs", runRow(record));
      for (const event of events) {
        const row = eventRow(event);
        if (row) insert(...row);
      }
    }
  })();
  for (const statement of inserts.values()) statement.finalize();
}

export function queryRuns(runs: LoadedRun[], sql: string, params: unknown[]): Record<string, unknown>[] {
  const db = new Database(":memory:");
  try {
    populate(db, runs);
    // Also stops "WITH … DELETE/INSERT/UPDATE", which passes the prefix check.
    db.run("PRAGMA query_only = ON");
    try {
      const statement = db.prepare(sql);
      try {
        return statement.all(...(params as SQLQueryBindings[])) as Record<string, unknown>[];
      } finally {
        statement.finalize();
      }
    } catch (error) {
      throw new LoomError("invalid", `query failed: ${(error as Error).message}`);
    }
  } finally {
    db.close();
  }
}
