/** Replay a finished run under a different configuration and compare the two. */
import {
  type App,
  type Config,
  type DeepPartial,
  type DriverEvent,
  LoomError,
  ROLES,
  type RunEvent,
  type RunOutcome,
  type RunRecord,
} from "../core/types.ts";

export interface EvalSide {
  runId: string;
  label: string;
  outcome: RunOutcome;
  criteriaMet: number;
  criteriaTotal: number;
  checksPassed: number;
  checksTotal: number;
  fixRounds: number;
  invocations: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Time spent in agent calls and checks, not wall clock. */
  durationMs: number;
  /** Role → model that ran. */
  models: Record<string, string>;
}

/** The driver's template for a worker's fix round. */
const FIX_TEMPLATE = "worker-fix";

type Verdict = "met" | "unmet" | "open";

export interface EvalComparison {
  itemId: string;
  original: EvalSide;
  replay: EvalSide;
  criteria: { id: string; original: Verdict; replay: Verdict }[];
}

/** Last verdict per criterion. Criteria of items other than the run's own are prefixed with the item id. */
function verdicts(record: RunRecord, events: RunEvent[]): Map<string, "met" | "unmet"> {
  const last = new Map<string, "met" | "unmet">();
  for (const event of events) {
    if (event.type !== "verdict") continue;
    const own = record.itemId === undefined || event.itemId === record.itemId;
    last.set(own ? event.criterionId : `${event.itemId}/${event.criterionId}`, event.status);
  }
  return last;
}

export function summarizeRun(record: RunRecord, events: RunEvent[]): EvalSide {
  const checks = new Map<string, number>();
  const models = new Map<string, Set<string>>();
  let fixRounds = 0;
  let invocations = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let durationMs = 0;
  for (const event of events) {
    if (event.type === "check") {
      checks.set(event.name, event.exitCode);
      durationMs += event.durationMs;
    } else if (event.type === "invocation") {
      invocations++;
      if (event.role === "worker" && event.promptTemplate === FIX_TEMPLATE) fixRounds++;
      inputTokens += event.usage?.inputTokens ?? 0;
      outputTokens += event.usage?.outputTokens ?? 0;
      costUsd += event.usage?.costUsd ?? 0;
      durationMs += event.durationMs;
      const used = models.get(event.role) ?? new Set<string>();
      models.set(event.role, used.add(event.reportedModel ?? event.model));
    }
  }
  const last = [...verdicts(record, events).values()];
  return {
    runId: record.id,
    label: record.label || record.id,
    outcome: record.outcome,
    criteriaMet: last.filter((status) => status === "met").length,
    criteriaTotal: last.length,
    checksPassed: [...checks.values()].filter((code) => code === 0).length,
    checksTotal: checks.size,
    fixRounds,
    invocations,
    inputTokens,
    outputTokens,
    costUsd,
    durationMs,
    models: Object.fromEntries([...models].map(([role, used]) => [role, [...used].join(", ")])),
  };
}

/** For each side, the role profile fields that differ between the two configs. */
function describeDifference(original: Config, replay: Config): [string, string] {
  const left: string[] = [];
  const right: string[] = [];
  for (const role of ROLES) {
    const a = original.roles?.[role];
    const b = replay.roles?.[role];
    for (const field of ["backend", "model", "effort", "prompt", "timeoutMinutes"] as const) {
      if (a?.[field] === b?.[field]) continue;
      left.push(`${role}.${field}=${a?.[field]}`);
      right.push(`${role}.${field}=${b?.[field]}`);
    }
  }
  return left.length ? [left.join(" "), right.join(" ")] : ["same roles", "same roles"];
}

function compare(
  itemId: string,
  original: { record: RunRecord; events: RunEvent[] },
  replay: { record: RunRecord; events: RunEvent[] },
): EvalComparison {
  const sides = [summarizeRun(original.record, original.events), summarizeRun(replay.record, replay.events)] as const;
  const [a, b] = [verdicts(original.record, original.events), verdicts(replay.record, replay.events)];
  const ids = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x.localeCompare(y, "en", { numeric: true }));
  const checkNames = new Set(
    [...original.events, ...replay.events].flatMap((event) => (event.type === "check" ? [event.name] : [])),
  );
  const labels = describeDifference(original.record.config, replay.record.config);
  const records = [original.record, replay.record];
  sides.forEach((side, i) => {
    // Out of everything either side was judged on, so that stopping early does not look like a smaller task.
    side.criteriaTotal = ids.length;
    side.checksTotal = checkNames.size;
    side.label = records[i]!.label || labels[i]!;
  });
  return {
    itemId,
    original: sides[0],
    replay: sides[1],
    criteria: ids.map((id) => ({ id, original: a.get(id) ?? "open", replay: b.get(id) ?? "open" })),
  };
}

export async function runEval(
  app: App,
  runId: string,
  overrides: DeepPartial<Config>,
  opts: { onEvent?: (e: DriverEvent) => void; signal?: AbortSignal } = {},
): Promise<EvalComparison> {
  const load = async (id: string) => {
    const run = await app.runlog.get(id);
    if (!run) throw new LoomError("not-found", `run not found: ${id}`);
    return run;
  };
  await load(runId);
  const summary = await app.driver.replay(runId, { overrides, onEvent: opts.onEvent, signal: opts.signal });
  // Reloaded after the replay so that outcomes recorded meanwhile are included.
  const [original, replay] = [await load(runId), await load(summary.runId)];
  return compare(original.record.itemId ?? summary.itemId, original, replay);
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function formatEvalComparison(c: EvalComparison): string {
  const { original, replay } = c;
  const row = (name: string, value: (side: EvalSide) => string): string[] => [name, value(original), value(replay)];
  const roles = [...new Set([...Object.keys(original.models), ...Object.keys(replay.models)])];
  const rows: string[][] = [
    ["", "original", "replay"],
    row("run", (s) => s.runId),
    row("config", (s) => s.label),
    row("outcome", (s) => s.outcome),
    row("criteria met", (s) => `${s.criteriaMet}/${s.criteriaTotal}`),
    row("checks passed", (s) => `${s.checksPassed}/${s.checksTotal}`),
    row("fix rounds", (s) => String(s.fixRounds)),
    row("agent calls", (s) => String(s.invocations)),
    row("input tokens", (s) => s.inputTokens.toLocaleString("en-US")),
    row("output tokens", (s) => s.outputTokens.toLocaleString("en-US")),
    row("cost (est.)", (s) => `$${s.costUsd.toFixed(2)}`),
    row("time", (s) => duration(s.durationMs)),
    ...roles.map((role) => row(`${role} model`, (s) => s.models[role] ?? "-")),
    ...c.criteria.map((criterion) => [`criterion ${criterion.id}`, criterion.original, criterion.replay]),
  ];
  const width = (column: number) => Math.max(...rows.map((cells) => cells[column]!.length));
  const [first, second] = [width(0), width(1)];
  const lines = rows.map(([name, a, b]) => `${name!.padEnd(first)}  ${a!.padEnd(second)}  ${b}`.trimEnd());
  return [`item ${c.itemId}`, ...lines].join("\n");
}
