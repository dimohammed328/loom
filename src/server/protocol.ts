/** Shapes that cross the wire between the server and the browser. Types only: web/ imports this file. */
import type { DoctorCheck } from "../audit/doctor.ts";
import type { EvalComparison, EvalSide } from "../audit/eval.ts";
import type {
  ApplyResult,
  Config,
  ConfigLayer,
  DriverEvent,
  Item,
  Plan,
  PlanError,
  Project,
  Question,
  RunEvent,
  RunRecord,
  Status,
} from "../core/types.ts";

// ───────────────────────────── REST ─────────────────────────────

export interface ApiErrorBody {
  error: { code: string; message: string };
}

export interface ProjectSummary extends Project {
  checkout?: string;
  counts: Partial<Record<Status, number>>;
}

export interface ProjectDetail extends ProjectSummary {
  context: string;
}

export interface EpicNode {
  epic: Item;
  stories: Item[];
}

export interface ProjectTree {
  epics: EpicNode[];
  /** Stories directly under the project. */
  stories: Item[];
  /** Ids of items that can start now. */
  ready: string[];
}

export interface PlanToApprove {
  item: Item;
  /** Draft stories of a draft epic. */
  children: Item[];
}

export interface Inbox {
  approve: PlanToApprove[];
  /** Runs that could not finish. */
  needsYou: Item[];
  /** Published work waiting for its pull request to be merged. */
  review: Item[];
}

export interface ItemDetail {
  item: Item;
  parent?: Item;
  children: Item[];
  dependsOn: Item[];
  dependents: Item[];
  runs: RunRecord[];
}

export interface RunDetail {
  record: RunRecord;
  events: RunEvent[];
}

export interface ConfigView {
  resolved: Config;
  /** Lowest precedence first. */
  layers: ConfigLayer[];
  /** Backends a role can use. */
  backends: string[];
}

export interface AuditFile {
  name: string;
  modifiedAt: string;
}

/** Applied plan, with the ids that were moved to "ready". */
export type ApplyResponse = ApplyResult & { ready?: string[] };

/** What an agent is doing right now, for runs hosted by this server. */
export interface LiveRun {
  runId: string;
  itemId: string;
  role?: string;
  activity?: string;
}

export type JobKind = "run" | "drain" | "eval" | "outcomes" | "audit";

/** Background work hosted by this server process. */
export interface Job {
  id: string;
  kind: JobKind;
  status: "running" | "done" | "failed" | "aborted";
  project?: string;
  itemId?: string;
  /** For evals: the run being replayed. */
  evalOf?: string;
  /** Runs in progress under this job. */
  live: LiveRun[];
  /** Every run this job started, in order. */
  runIds: string[];
  startedAt: string;
  endedAt?: string;
  error?: string;
  /** For evals, an EvalComparison. */
  result?: unknown;
}

// ───────────────────────────── Grooming ─────────────────────────────

export type GroomEntry = { id: string; at: string } & (
  | { kind: "user"; text: string; editedPlan?: boolean }
  | { kind: "assistant"; text: string; streaming?: boolean }
  | { kind: "activity"; steps: { name: string; summary: string }[] }
  | { kind: "question"; questions: Question[]; state: "open" | "answered" | "declined"; answers?: Record<string, string> }
  | { kind: "proposal"; revision: number }
  | { kind: "applied"; created: { ref: string; id: string; title: string }[]; ready: boolean }
  | { kind: "error"; text: string }
);

export interface Proposal {
  plan: Plan;
  /** Increases every time the agent proposes. */
  revision: number;
  by: "agent" | "user";
  applied: boolean;
}

export interface GroomSummary {
  /** Also the id of the session's run. */
  id: string;
  project: string;
  title: string;
  state: "idle" | "working" | "waiting" | "closed";
  createdAt: string;
  updatedAt: string;
  hasProposal: boolean;
}

export interface GroomSnapshot extends GroomSummary {
  entries: GroomEntry[];
  proposal?: Proposal;
}

export type GroomUpdate =
  | { op: "entry"; entry: GroomEntry }
  | { op: "delta"; entryId: string; text: string }
  | { op: "session"; summary: GroomSummary; proposal?: Proposal };

// ───────────────────────────── WebSocket ─────────────────────────────

/** "runs": every live run. "run:<id>": one run. "groom:<id>": one grooming session. */
export type Topic = "runs" | `run:${string}` | `groom:${string}`;

export type ServerMessage =
  | { type: "hello" }
  | { type: "driver"; event: DriverEvent }
  | { type: "job"; job: Job }
  | { type: "item-changed"; project: string; id: string }
  | { type: "run-changed"; project: string; runId: string }
  | { type: "project-changed"; project: string }
  | { type: "config-changed" }
  | { type: "groom-list" }
  | { type: "groom-snapshot"; session: GroomSnapshot }
  | { type: "groom"; sessionId: string; update: GroomUpdate }
  | { type: "error"; code: string; message: string };

export type ClientMessage =
  | { type: "subscribe"; topic: Topic }
  | { type: "unsubscribe"; topic: Topic }
  | { type: "groom-message"; sessionId: string; text: string }
  | { type: "groom-answer"; sessionId: string; entryId: string; answers: Record<string, string> | null }
  | { type: "groom-revise"; sessionId: string; plan: Plan; note: string }
  | { type: "groom-interrupt"; sessionId: string };

export type { DoctorCheck, EvalComparison, EvalSide, PlanError };
