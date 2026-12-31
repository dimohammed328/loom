/** Turn a run's flat event list into what the timeline shows. */
import type {
  CheckRecord,
  InvocationRecord,
  LogRecord,
  OutcomeRecord,
  RunEvent,
  StatusRecord,
  VerdictRecord,
} from "../../../src/core/types.ts";

export type TimelineEntry =
  | { kind: "invocation"; seq: number; at: string; invocation: InvocationRecord }
  /** `verdict` is set when the check decided a command criterion. */
  | { kind: "check"; seq: number; at: string; check: CheckRecord; verdict?: VerdictRecord }
  | { kind: "verdicts"; seq: number; at: string; verdicts: VerdictRecord[] }
  | { kind: "status"; seq: number; at: string; status: StatusRecord }
  | { kind: "outcome"; seq: number; at: string; outcome: OutcomeRecord }
  | { kind: "log"; seq: number; at: string; log: LogRecord };

export function buildTimeline(events: RunEvent[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const { seq } = event;
    switch (event.type) {
      case "invocation":
        entries.push({ kind: "invocation", seq, at: event.startedAt, invocation: event });
        break;
      case "check":
        entries.push({ kind: "check", seq, at: event.at, check: event });
        break;
      case "verdict": {
        const check =
          event.by === "check" &&
          entries.findLast((e) => e.kind === "check" && e.check.name === `criterion:${event.criterionId}`);
        const last = entries.at(-1);
        if (check && check.kind === "check" && !check.verdict) check.verdict = event;
        else if (last?.kind === "verdicts" && last.verdicts[0]?.by === event.by) last.verdicts.push(event);
        else entries.push({ kind: "verdicts", seq, at: event.at, verdicts: [event] });
        break;
      }
      case "status":
        entries.push({ kind: "status", seq, at: event.at, status: event });
        break;
      case "outcome":
        entries.push({ kind: "outcome", seq, at: event.at, outcome: event });
        break;
      case "log":
        entries.push({ kind: "log", seq, at: event.at, log: event });
        break;
    }
  }
  return entries;
}

/** Add an event that arrived live; one that is already there is ignored. */
export const mergeEvent = (events: RunEvent[], event: RunEvent): RunEvent[] =>
  events.some((known) => known.seq === event.seq) ? events : [...events, event];

export interface RunTotals {
  invocations: number;
  agentMs: number;
  inputTokens: number;
  outputTokens: number;
  /** Undefined when no backend reported a cost. */
  costUsd?: number;
}

export function runTotals(events: RunEvent[]): RunTotals {
  const totals: RunTotals = { invocations: 0, agentMs: 0, inputTokens: 0, outputTokens: 0 };
  for (const event of events) {
    if (event.type !== "invocation") continue;
    const { usage } = event;
    totals.invocations++;
    totals.agentMs += event.durationMs;
    totals.inputTokens += usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    totals.outputTokens += usage.outputTokens;
    if (usage.costUsd !== undefined) totals.costUsd = (totals.costUsd ?? 0) + usage.costUsd;
  }
  return totals;
}
