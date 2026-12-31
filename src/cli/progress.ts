/** One line per notable driver event. */
import type { DriverEvent, RunEvent } from "../core/types.ts";
import { duration, oneLine } from "./format.ts";

export function describeEvent(event: RunEvent): string {
  switch (event.type) {
    case "invocation": {
      const result = event.ok ? "ok" : `failed: ${event.error?.kind} ${oneLine(event.error?.message ?? "")}`;
      return `${event.role} #${event.attempt} (${event.reportedModel ?? event.model}) ${duration(event.durationMs)} ${result}`;
    }
    case "check": {
      const passed = event.exitCode === 0;
      const result = passed ? "passed" : `failed (exit ${event.exitCode})`;
      return `check ${event.name} ${result} ${duration(event.durationMs)}`;
    }
    case "verdict":
      return `verdict ${event.itemId}/${event.criterionId} ${event.status} (${event.by}): ${oneLine(event.evidence, 80)}`;
    case "status":
      return `${event.itemId}: ${event.from} → ${event.to}${event.detail ? ` (${oneLine(event.detail)})` : ""}`;
    case "outcome":
      return `outcome ${event.kind}: ${oneLine(event.detail)}`;
    case "log":
      return oneLine(event.message);
  }
}

/** Returns a `DriverEvent` listener that writes progress lines; agent chatter is left out. */
export function progressPrinter(write: (line: string) => void): (event: DriverEvent) => void {
  return (event) => {
    switch (event.type) {
      case "run-started":
        return write(`[${event.itemId}] run ${event.runId} started`);
      case "run-event":
        return write(`  [${event.runId}] ${describeEvent(event.event)}`);
      case "run-finished":
        return write(`[${event.itemId}] run ${event.runId} finished: ${event.outcome}`);
    }
  };
}
