/**
 * Shared contracts for loom. Every module codes against these types.
 * Changing a type here affects every module: keep changes additive where
 * possible and update docs/DESIGN.md when a contract changes.
 */

// ───────────────────────────── Items ─────────────────────────────

export type ItemType = "epic" | "story";

/**
 * Fixed state machine. The driver makes every transition except
 * draft → ready (approval) and anything → dropped (the user's call).
 */
export type Status = "draft" | "ready" | "running" | "needs-you" | "done" | "dropped";

export const STATUSES: readonly Status[] = [
  "draft",
  "ready",
  "running",
  "needs-you",
  "done",
  "dropped",
];

export type CriterionKind = "command" | "judged";
export type CriterionStatus = "open" | "met" | "unmet";

/** One acceptance criterion. `command` criteria are run by the driver; `judged` ones by the validator. */
export interface Criterion {
  /** Stable within the item: "c1", "c2", … */
  id: string;
  text: string;
  kind: CriterionKind;
  /** Shell command expected to exit 0. Required when kind is "command". */
  command?: string;
  status: CriterionStatus;
  /** Why it was judged met/unmet (command output tail, or the validator's evidence). */
  evidence?: string;
}

/** Optional planner guidance for the worker. Not tracked, not enforced. */
export interface Task {
  title: string;
  instructions?: string;
}

export interface Note {
  /** ISO-8601 UTC. */
  at: string;
  /** "user", or "<role>:<backend>/<model>", or "driver". */
  author: string;
  text: string;
}

/** Why an item is waiting on the user. Present iff status is "needs-you". */
export interface NeedsYou {
  reason:
    | "plan-approval"
    | "budget-exhausted"
    | "checks-failing"
    | "merge-conflict"
    | "agent-error"
    | "usage-limit"
    /** Work is finished and published; waiting for its pull request (or pushed branch) to be merged. */
    | "review"
    /** Push or pull-request creation failed. */
    | "publish-failed"
    /** An epic's own criteria or checks failed on the integration branch. */
    | "criteria-unmet";
  detail: string;
  /** Run that raised it, if any. */
  runId?: string;
}

export interface Item {
  /** Short random id, unique across the whole store. See ID_ALPHABET. */
  id: string;
  project: string;
  type: ItemType;
  title: string;
  status: Status;
  /** Epic id. Only stories have parents; stories may also sit directly under the project. */
  parent?: string;
  /** Ids of items that must be "done" first. Stories depend on stories; epics on epics. */
  dependsOn: string[];
  criteria: Criterion[];
  /** Optional guidance (stories only). */
  tasks: Task[];
  notes: Note[];
  needsYou?: NeedsYou;
  /** Git branch the driver created for this item. */
  branch?: string;
  prUrl?: string;
  /** Per-item overrides, same shape as config overrides (e.g. {roles:{worker:{model:"…"}}}). */
  overrides?: DeepPartial<Config>;
  createdAt: string;
  updatedAt: string;
  /** Free-form markdown: summary, context, constraints, interfaces, out of scope. */
  body: string;
}

export const ID_ALPHABET = "abcdefghjkmnpqrstvwxyz23456789";
export const ID_LENGTH = 6;

// ───────────────────────────── Projects ─────────────────────────────

/** A deterministic check the driver runs itself in the worktree (tests, lint, typecheck). */
export interface Check {
  name: string;
  command: string;
  /** Default 600. */
  timeoutSeconds?: number;
}

/** Stored at projects/<name>/project.toml. Nothing about a project lives in the project's own repo. */
export interface Project {
  name: string;
  /** Normalized remote URL used to recognise the repo. See normalizeRemote in store. */
  repo: string;
  defaultBranch: string;
  checks: Check[];
  overrides?: DeepPartial<Config>;
}

// ───────────────────────────── Plan (groom output) ─────────────────────────────

export interface PlanCriterion {
  text: string;
  kind: CriterionKind;
  command?: string;
}

export interface PlanItem {
  /** Local handle used for dependsOn within the same plan. */
  ref: string;
  type: ItemType;
  title: string;
  body: string;
  criteria: PlanCriterion[];
  tasks?: Task[];
  /** Refs within this plan, or ids of existing items. */
  dependsOn?: string[];
  /** Stories of an epic. Only valid on epics. */
  children?: PlanItem[];
}

export interface Plan {
  project: string;
  /** Existing epic id to attach root stories to (optional). */
  parent?: string;
  items: PlanItem[];
}

export interface PlanError {
  /** JSON-pointer-ish path, e.g. "items[0].children[2].dependsOn[0]". */
  path: string;
  code:
    | "missing-field"
    | "invalid-type"
    | "unknown-ref"
    | "duplicate-ref"
    | "cycle"
    | "invalid-nesting"
    | "missing-command"
    | "unknown-project"
    | "unknown-parent";
  message: string;
}

export type ApplyResult =
  | { ok: true; created: { ref: string; id: string }[] }
  | { ok: false; errors: PlanError[] };

// ───────────────────────────── Store ─────────────────────────────

export interface ItemFilter {
  project?: string;
  type?: ItemType;
  status?: Status | Status[];
  parent?: string;
}

export type ItemPatch = Partial<
  Pick<
    Item,
    | "title"
    | "status"
    | "parent"
    | "dependsOn"
    | "criteria"
    | "tasks"
    | "needsYou"
    | "branch"
    | "prUrl"
    | "overrides"
    | "body"
  >
> & {
  /** Explicitly clear optional fields. */
  clear?: ("needsYou" | "branch" | "prUrl" | "parent" | "overrides")[];
};

/**
 * Files are the only state. Implementations read from disk on every call
 * (no persistent index); writes are atomic (temp file + rename).
 */
export interface Store {
  /** Absolute path of $LOOM_DIR. */
  readonly root: string;

  // projects
  listProjects(): Promise<Project[]>;
  getProject(name: string): Promise<Project | undefined>;
  createProject(project: Project): Promise<Project>;
  updateProject(name: string, patch: Partial<Omit<Project, "name">>): Promise<Project>;
  /** Find the project whose repo matches this remote URL (after normalization). */
  projectForRemote(remoteUrl: string): Promise<Project | undefined>;
  /** Standing notes injected into agent prompts. Empty string when absent. */
  readContext(project: string): Promise<string>;
  writeContext(project: string, text: string): Promise<void>;

  // items
  listItems(filter?: ItemFilter): Promise<Item[]>;
  getItem(id: string): Promise<Item | undefined>;
  /** Throws LoomError("not-found") when absent. */
  requireItem(id: string): Promise<Item>;
  createItem(input: NewItem): Promise<Item>;
  updateItem(id: string, patch: ItemPatch): Promise<Item>;
  addNote(id: string, author: string, text: string): Promise<Item>;
  children(epicId: string): Promise<Item[]>;

  // graph
  /** Items with status "ready" whose dependencies are all "done". Stories under a non-ready/running epic are excluded. */
  ready(filter?: { project?: string; parent?: string; type?: ItemType }): Promise<Item[]>;
  /** Items in "needs-you" plus drafts awaiting approval. */
  inbox(project?: string): Promise<Item[]>;
  /** Validate and create a whole plan atomically (all-or-nothing). New items start as "draft". */
  apply(plan: Plan, opts?: { dryRun?: boolean }): Promise<ApplyResult>;

  // machine-local (never synced): where each project's checkout lives on this machine
  getCheckout(project: string): Promise<string | undefined>;
  setCheckout(project: string, path: string): Promise<void>;

  // paths
  projectDir(project: string): string;
  runsDir(project: string): string;
  worktreesDir(project: string): string;
}

export type NewItem = Pick<Item, "project" | "type" | "title"> &
  Partial<Pick<Item, "status" | "parent" | "dependsOn" | "criteria" | "tasks" | "body" | "overrides">>;

// ───────────────────────────── Config ─────────────────────────────

/** Add a name here and an entry in src/agents/index.ts to support another vendor. */
export type BackendName = "claude" | "fake";
export type RoleName = "planner" | "worker" | "validator" | "resolver" | "auditor";
export const ROLES: readonly RoleName[] = ["planner", "worker", "validator", "resolver", "auditor"];
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface RoleProfile {
  backend: BackendName;
  model: string;
  effort: Effort;
  /** Prompt template name (file stem under prompts/). */
  prompt: string;
  timeoutMinutes: number;
}

export interface Config {
  roles: Record<RoleName, RoleProfile>;
  run: {
    /** Recipe name: "default" | "quick" | "best-of-n" | … */
    recipe: string;
    /** Max stories running at once in an epic. */
    concurrency: number;
    /** Worker fix rounds after the first attempt before giving up to needs-you. */
    maxFixRounds: number;
    /** Candidates for the best-of-n recipe. */
    bestOf: number;
  };
  plan: {
    /** Whether the planner writes task guidance. */
    detail: "none" | "tasks" | "auto";
  };
  git: {
    /** Variables: {slug} (kebab title, ≤40 chars), {id}. Must not mention loom. */
    branchTemplate: string;
    /** "pr": push + open PR. "push": push only. "none": leave the local branch. */
    finalize: "pr" | "push" | "none";
    /** Open PRs as drafts. */
    draftPr: boolean;
  };
}

export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

/** One layer of overrides with a label for diagnostics ("defaults", "user", "project", "item", "cli"). */
export interface ConfigLayer {
  source: string;
  values: DeepPartial<Config>;
}

// ───────────────────────────── Agents ─────────────────────────────

export type JsonSchema = Record<string, unknown>;

/** A tool implemented by the host process that the agent can call. */
export interface HostTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  execute(args: unknown): Promise<string>;
}

export interface Question {
  id: string;
  question: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}

export type AgentEvent =
  | { type: "text-delta"; text: string }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; summary: string }
  | { type: "status"; message: string };

export interface AgentRequest {
  role: RoleName;
  profile: RoleProfile;
  prompt: string;
  /** Appended to the backend's default system prompt. */
  systemPrompt?: string;
  cwd: string;
  /** "read-only": no file writes or mutating commands. "write": may edit files and run commands inside cwd. */
  access: "read-only" | "write";
  /** When set, the backend must return parsed, schema-conforming JSON in AgentResult.output. */
  outputSchema?: JsonSchema;
  tools?: HostTool[];
  /** Continue an earlier session (multi-turn chat is repeated run() calls with this set). */
  resumeSession?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  /** Answer the agent's clarifying questions. Absent → questions are declined. */
  onQuestion?: (questions: Question[]) => Promise<Record<string, string> | null>;
  /** Raw backend messages are appended here (one JSON value per line) for the transcript. */
  onRaw?: (message: unknown) => void;
}

export type AgentErrorKind = "usage-limit" | "timeout" | "aborted" | "auth" | "invalid-output" | "failed";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Client-side estimate; not a bill. */
  costUsd?: number;
}

export interface AgentResult {
  ok: boolean;
  error?: { kind: AgentErrorKind; message: string };
  /** Final assistant text. */
  text: string;
  /** Parsed structured output when outputSchema was given and ok is true. */
  output?: unknown;
  sessionId?: string;
  /** Model that actually ran, as reported by the backend. */
  model?: string;
  /** Backend CLI/SDK version, for reproducibility. */
  backendVersion?: string;
  usage: Usage;
  durationMs: number;
}

export interface Backend {
  readonly name: BackendName;
  run(request: AgentRequest): Promise<AgentResult>;
  /** Cheap health check used by `loom doctor`. */
  check(): Promise<{ ok: boolean; version?: string; detail: string }>;
}

// ───────────────────────────── Prompts ─────────────────────────────

export interface RenderedPrompt {
  template: string;
  /** sha256 of the template source (before variable substitution), hex, first 12 chars. */
  hash: string;
  text: string;
}

export interface Prompts {
  /** Resolve `name` from $LOOM_DIR/prompts/<name>.md, falling back to the packaged prompts/. `{{var}}` substitution; unknown vars throw. */
  render(name: string, vars: Record<string, string>): Promise<RenderedPrompt>;
  list(): Promise<string[]>;
}

// ───────────────────────────── Structured outputs ─────────────────────────────

export interface WorkerReport {
  summary: string;
  /** One entry per planned task, in order; empty when the story had no tasks. */
  tasks: { title: string; done: boolean; deviation?: string }[];
  concerns: string[];
  /** True when the worker believes every criterion is satisfied. */
  complete: boolean;
}

export interface ValidatorReport {
  verdicts: { id: string; status: "met" | "unmet"; evidence: string }[];
  summary: string;
  /** Concrete instructions for the worker's next fix round; empty when everything is met. */
  fixNotes: string;
}

export interface ResolverReport {
  resolved: boolean;
  summary: string;
}

// ───────────────────────────── Run log ─────────────────────────────

export type RunKind = "run" | "eval" | "groom" | "audit";
export type RunOutcome = "running" | "done" | "needs-you" | "failed" | "aborted";

export interface RunRecord {
  id: string;
  kind: RunKind;
  project: string;
  /** Item being run (absent for project-wide audits and unattached groom sessions). */
  itemId?: string;
  recipe?: string;
  /** For evals: the run being replayed. */
  evalOf?: string;
  /** Free-form label, e.g. the --set overrides used. */
  label?: string;
  startedAt: string;
  endedAt?: string;
  outcome: RunOutcome;
  /** Fully resolved config snapshot. */
  config: Config;
  baseSha?: string;
  headSha?: string;
  branch?: string;
  prUrl?: string;
  /** Version of loom that produced the record. */
  loomVersion: string;
}

export interface InvocationRecord {
  type: "invocation";
  id: string;
  runId: string;
  seq: number;
  role: RoleName;
  /** 1-based attempt of this role within the run. */
  attempt: number;
  backend: BackendName;
  model: string;
  effort: Effort;
  promptTemplate: string;
  promptHash: string;
  prompt: string;
  startedAt: string;
  endedAt: string;
  ok: boolean;
  error?: AgentResult["error"];
  text: string;
  output?: unknown;
  sessionId?: string;
  reportedModel?: string;
  backendVersion?: string;
  usage: Usage;
  durationMs: number;
  /** Relative path of the gzipped raw transcript inside the run directory. */
  transcript?: string;
  shaBefore?: string;
  shaAfter?: string;
  diffStat?: { files: number; insertions: number; deletions: number };
}

export interface CheckRecord {
  type: "check";
  runId: string;
  seq: number;
  at: string;
  /** Project check name, or "criterion:<id>" for a command criterion. */
  name: string;
  command: string;
  exitCode: number;
  durationMs: number;
  /** Last ~4KB of combined output. */
  outputTail: string;
}

export interface VerdictRecord {
  type: "verdict";
  runId: string;
  seq: number;
  at: string;
  itemId: string;
  criterionId: string;
  status: "met" | "unmet";
  evidence: string;
  by: "check" | "validator";
}

export interface StatusRecord {
  type: "status";
  runId: string;
  seq: number;
  at: string;
  itemId: string;
  from: Status;
  to: Status;
  detail?: string;
}

export interface OutcomeRecord {
  type: "outcome";
  runId: string;
  seq: number;
  at: string;
  kind: "pr-merged" | "pr-closed" | "review-comment" | "followup-commit" | "revert";
  detail: string;
}

export interface LogRecord {
  type: "log";
  runId: string;
  seq: number;
  at: string;
  message: string;
}

export type RunEvent =
  | InvocationRecord
  | CheckRecord
  | VerdictRecord
  | StatusRecord
  | OutcomeRecord
  | LogRecord;

/** Distributive Omit so a union keeps its discriminants. */
export type NewRunEvent = RunEvent extends infer E
  ? E extends RunEvent
    ? Omit<E, "runId" | "seq">
    : never
  : never;

/** Handle for one in-progress run. Appends are durable immediately (JSONL). */
export interface RunHandle {
  readonly record: RunRecord;
  readonly dir: string;
  append(event: NewRunEvent): Promise<RunEvent>;
  /** Returns a writer for a raw transcript; `path` is relative to the run dir. */
  openTranscript(invocationId: string): { path: string; write(message: unknown): void; close(): Promise<void> };
  update(patch: Partial<Omit<RunRecord, "id" | "kind" | "project">>): Promise<void>;
  finish(outcome: Exclude<RunOutcome, "running">): Promise<void>;
  /** Subscribe to events appended through this handle (used by the server for live views). */
  subscribe(listener: (event: RunEvent) => void): () => void;
}

export interface RunFilter {
  project?: string;
  itemId?: string;
  kind?: RunKind;
  outcome?: RunOutcome;
  limit?: number;
}

export interface RunLog {
  start(input: Omit<RunRecord, "id" | "startedAt" | "outcome" | "loomVersion">): Promise<RunHandle>;
  /** Re-open an unfinished run to resume it. */
  open(runId: string): Promise<RunHandle>;
  list(filter?: RunFilter): Promise<RunRecord[]>;
  get(runId: string): Promise<{ record: RunRecord; events: RunEvent[] } | undefined>;
  readTranscript(runId: string, invocationId: string): Promise<string | undefined>;
  /** Attach a late outcome to a finished run. */
  appendOutcome(runId: string, outcome: Omit<OutcomeRecord, "type" | "runId" | "seq">): Promise<void>;
  /**
   * Load every run into an in-memory SQLite database and run a read-only query.
   * Tables: runs, invocations, checks, verdicts, statuses, outcomes (see docs/DESIGN.md).
   */
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

// ───────────────────────────── Driver ─────────────────────────────

export interface RunOptions {
  /** Extra override layer from the command line (--set). */
  overrides?: DeepPartial<Config>;
  signal?: AbortSignal;
  /** Live progress for CLI/server. */
  onEvent?: (event: DriverEvent) => void;
  /** Path of the project checkout; defaults to the stored checkout for the project. */
  checkout?: string;
}

export type DriverEvent =
  | { type: "run-started"; runId: string; itemId: string }
  | { type: "run-event"; runId: string; event: RunEvent }
  | { type: "agent-event"; runId: string; itemId: string; role: RoleName; event: AgentEvent }
  | { type: "run-finished"; runId: string; itemId: string; outcome: RunOutcome };

export interface RunSummary {
  runId: string;
  itemId: string;
  outcome: RunOutcome;
  prUrl?: string;
  branch?: string;
  detail?: string;
}

export interface Driver {
  /** Run one story, or an epic with all its ready stories. Resumes if the item is already "running". */
  run(itemId: string, opts?: RunOptions): Promise<RunSummary>;
  /** Run everything ready (optionally within one project) until the queue is empty. */
  drain(project?: string, opts?: RunOptions): Promise<RunSummary[]>;
  /**
   * Replay a finished run's item from its recorded baseSha in a scratch worktree
   * under `opts.overrides`. Records a run of kind "eval". Never pushes, opens a PR,
   * merges, or changes item status/criteria.
   */
  replay(runId: string, opts?: RunOptions): Promise<RunSummary>;
}

/** Dependencies handed to the driver, the server, and the CLI. Built once by src/app.ts. */
export interface App {
  store: Store;
  runlog: RunLog;
  prompts: Prompts;
  backends: Record<BackendName, Backend>;
  driver: Driver;
  /** Resolve config for an item (defaults < user < project < epic < item < extra). */
  resolveConfig(itemId: string | undefined, project: string, extra?: DeepPartial<Config>): Promise<Config>;
}

// ───────────────────────────── Errors ─────────────────────────────

export type LoomErrorCode =
  | "not-found"
  | "duplicate"
  | "cycle"
  | "invalid"
  | "conflict"
  | "git"
  | "config"
  | "backend";

export class LoomError extends Error {
  constructor(
    public readonly code: LoomErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LoomError";
  }
}

/** CLI exit codes, keyed by error code. */
export const EXIT_CODES: Record<LoomErrorCode, number> = {
  "not-found": 2,
  duplicate: 3,
  cycle: 4,
  invalid: 5,
  conflict: 6,
  git: 7,
  config: 8,
  backend: 9,
};
