/**
 * JSON Schemas for structured agent outputs and the plan document.
 *
 * Written in the strict subset both vendors accept: every object lists all of
 * its properties in `required` and sets `additionalProperties: false`.
 * Optional values are expressed as empty strings/arrays, not absent keys.
 */
import type { JsonSchema } from "./types.ts";

const str = { type: "string" } as const;
const bool = { type: "boolean" } as const;

function obj(properties: Record<string, unknown>): JsonSchema {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function arr(items: unknown): JsonSchema {
  return { type: "array", items };
}

export const WORKER_REPORT_SCHEMA: JsonSchema = obj({
  summary: str,
  tasks: arr(obj({ title: str, done: bool, deviation: str })),
  concerns: arr(str),
  complete: bool,
});

export const VALIDATOR_REPORT_SCHEMA: JsonSchema = obj({
  verdicts: arr(obj({ id: str, status: { type: "string", enum: ["met", "unmet"] }, evidence: str })),
  summary: str,
  fixNotes: str,
});

export const RESOLVER_REPORT_SCHEMA: JsonSchema = obj({
  resolved: bool,
  summary: str,
});

export const AUDITOR_REPORT_SCHEMA: JsonSchema = obj({
  summary: str,
  findings: arr(
    obj({
      title: str,
      severity: { type: "string", enum: ["high", "medium", "low"] },
      evidence: str,
      cause: str,
      recommendation: str,
    }),
  ),
  comparisons: arr(obj({ title: str, numbers: str, confidence: str })),
});

export interface AuditorReport {
  summary: string;
  findings: {
    title: string;
    severity: "high" | "medium" | "low";
    evidence: string;
    cause: string;
    recommendation: string;
  }[];
  comparisons: { title: string; numbers: string; confidence: string }[];
}

const planCriterion = obj({
  text: str,
  kind: { type: "string", enum: ["command", "judged"] },
  /** Empty string for judged criteria. */
  command: str,
});

const planTask = obj({ title: str, instructions: str });

const planStory = obj({
  ref: str,
  type: { type: "string", enum: ["story"] },
  title: str,
  body: str,
  criteria: arr(planCriterion),
  tasks: arr(planTask),
  dependsOn: arr(str),
});

const planRootItem = obj({
  ref: str,
  type: { type: "string", enum: ["epic", "story"] },
  title: str,
  body: str,
  criteria: arr(planCriterion),
  tasks: arr(planTask),
  dependsOn: arr(str),
  /** Stories of an epic; empty for a story. */
  children: arr(planStory),
});

/**
 * The plan document a planner submits. Looser inputs (absent optional keys)
 * are also accepted by `Store.apply`; this schema is the strict form agents
 * are asked to produce. An empty `command` on a judged criterion and empty
 * arrays are normalized away by `normalizePlan`.
 */
export const PLAN_SCHEMA: JsonSchema = obj({
  project: str,
  /** Id of an existing epic to attach root stories to, or empty. */
  parent: str,
  items: arr(planRootItem),
});
