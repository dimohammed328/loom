/** The only place that calls a backend: renders the prompt, records the call. */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentEvent,
  AgentRequest,
  AgentResult,
  Backend,
  BackendName,
  Config,
  HostTool,
  InvocationRecord,
  JsonSchema,
  Prompts,
  RoleName,
  RunHandle,
} from "../core/types.ts";
import { readEvents, TRANSCRIPTS_DIR } from "../runlog/files.ts";
import { type DiffStat, Git } from "./git.ts";

export interface InvokeContext {
  prompts: Prompts;
  backends: Record<BackendName, Backend>;
  run: RunHandle;
  config: Config;
  cwd: string;
  signal?: AbortSignal;
  onAgentEvent?: (role: RoleName, event: AgentEvent) => void;
}

export interface InvokeOptions {
  access: "read-only" | "write";
  /** Template name; defaults to config.roles[role].prompt. */
  template?: string;
  /** When set, the rendered template is sent as the system prompt and this text as the prompt (chat turns). Otherwise the rendered template is the prompt. */
  userPrompt?: string;
  outputSchema?: JsonSchema;
  tools?: HostTool[];
  resumeSession?: string;
  onQuestion?: AgentRequest["onQuestion"];
}

interface Counters {
  /** Highest invocation number used in this run. */
  last: number;
  attempts: Map<RoleName, number>;
}

/** Per run handle, so calls running at the same time get distinct ids. Seeded from disk for re-opened runs. */
const counters = new WeakMap<RunHandle, Promise<Counters>>();

async function loadCounters(run: RunHandle): Promise<Counters> {
  const attempts = new Map<RoleName, number>();
  let last = 0;
  const note = (id: string) => {
    last = Math.max(last, Number.parseInt(id, 10) || 0);
  };
  for (const event of await readEvents(run.dir)) {
    if (event.type !== "invocation") continue;
    note(event.id);
    attempts.set(event.role, (attempts.get(event.role) ?? 0) + 1);
  }
  // A call cut off by a crash leaves a transcript but no record; keep that transcript.
  for (const file of await readdir(join(run.dir, TRANSCRIPTS_DIR)).catch(() => [])) note(file);
  return { last, attempts };
}

async function nextInvocation(run: RunHandle, role: RoleName): Promise<{ id: string; attempt: number }> {
  let state = counters.get(run);
  if (!state) {
    state = loadCounters(run);
    counters.set(run, state);
  }
  const current = await state;
  const attempt = (current.attempts.get(role) ?? 0) + 1;
  current.attempts.set(role, attempt);
  return { id: `${++current.last}-${role}`, attempt };
}

export async function invokeRole(
  ctx: InvokeContext,
  role: RoleName,
  vars: Record<string, string>,
  opts: InvokeOptions,
): Promise<{ record: InvocationRecord; result: AgentResult }> {
  const profile = ctx.config.roles[role];
  const rendered = await ctx.prompts.render(opts.template ?? profile.prompt, vars);
  const prompt = opts.userPrompt ?? rendered.text;

  const git = new Git(ctx.cwd);
  const shaBefore = (await git.isWorkTree()) ? await git.commit("HEAD") : undefined;

  const { id, attempt } = await nextInvocation(ctx.run, role);
  const transcript = ctx.run.openTranscript(id);
  const started = Date.now();

  let result: AgentResult;
  try {
    result = await ctx.backends[profile.backend].run({
      role,
      profile,
      prompt,
      ...(opts.userPrompt !== undefined && { systemPrompt: rendered.text }),
      cwd: ctx.cwd,
      access: opts.access,
      outputSchema: opts.outputSchema,
      tools: opts.tools,
      resumeSession: opts.resumeSession,
      signal: ctx.signal,
      onQuestion: opts.onQuestion,
      onRaw: (message) => transcript.write(message),
      onEvent: (event) => {
        try {
          ctx.onAgentEvent?.(role, event);
        } catch (error) {
          // A broken viewer must not fail the call.
          console.error("agent event listener failed:", error);
        }
      },
    });
  } catch (error) {
    result = {
      ok: false,
      error: {
        kind: ctx.signal?.aborted ? "aborted" : "failed",
        message: error instanceof Error ? error.message : String(error),
      },
      text: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: Date.now() - started,
    };
  }
  const endedAt = new Date().toISOString();
  const saved = await transcript.close().then(
    () => true,
    () => false,
  );

  const shaAfter = shaBefore && (await git.commit("HEAD"));
  let diffStat: DiffStat | undefined;
  if (shaBefore && shaAfter) {
    // A writing agent may have left changes uncommitted; those are its work too.
    diffStat = await git.diffStat(shaBefore, opts.access === "write" ? undefined : shaAfter).catch(() => undefined);
  }

  const record = await ctx.run.append({
    type: "invocation",
    id,
    role,
    attempt,
    backend: profile.backend,
    model: profile.model,
    effort: profile.effort,
    promptTemplate: rendered.template,
    promptHash: rendered.hash,
    prompt,
    startedAt: new Date(started).toISOString(),
    endedAt,
    ok: result.ok,
    error: result.error,
    text: result.text,
    output: result.output,
    sessionId: result.sessionId,
    reportedModel: result.model,
    backendVersion: result.backendVersion,
    usage: result.usage,
    durationMs: result.durationMs,
    transcript: saved ? transcript.path : undefined,
    shaBefore,
    shaAfter,
    diffStat,
  });
  return { record: record as InvocationRecord, result };
}
