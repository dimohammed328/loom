/** Claude backend, on @anthropic-ai/claude-agent-sdk. */
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  type CanUseTool,
  createSdkMcpServer,
  type Options,
  query,
  type SDKMessage,
  type SDKResultMessage,
  tool,
  USAGE_LIMIT_ERROR_PREFIXES,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type {
  AgentErrorKind,
  AgentEvent,
  AgentRequest,
  AgentResult,
  Backend,
  HostTool,
  Question,
  Usage,
} from "../core/types.ts";
import {
  type AgentError,
  checkOutput,
  classifyMessage,
  DECLINED,
  errorMessage,
  type GitDirs,
  gitDirs,
  NO_USAGE,
  oneLine,
  packageCaches,
  parseVersion,
  probe,
  runLimits,
  scrubEnv,
  UsageLedger,
} from "./shared.ts";

/** Key of the in-process MCP server that carries `AgentRequest.tools`. */
export const HOST_SERVER = "host";

const READ_TOOLS = ["Read", "Grep", "Glob"];
const READ_ONLY_TOOLS = [...READ_TOOLS, "Bash"];
/**
 * An explicit list rather than the full preset: the preset also has tools that
 * outlive the run or leave cwd (cron jobs, wake-ups, worktrees, messaging).
 */
const WRITE_TOOLS = [
  ...READ_TOOLS,
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
  "Task",
  "TaskStop",
  "Skill",
  "WebFetch",
  "WebSearch",
];

/**
 * Removed from the child environment: API credentials (loom only uses the
 * signed-in plan), and the markers Claude Code sets for its own children, so
 * that loom started from inside a Claude Code session still gets a normal one.
 */
const SCRUBBED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SSE_PORT",
];

export function claudeEnv(env: Record<string, string | undefined>): Record<string, string> {
  return scrubEnv(env, SCRUBBED_ENV);
}

/**
 * The OS sandbox is what limits shell commands; without it a command could
 * write anywhere. Network access is allowed either way.
 *
 * "write": cwd, the temp directory and package caches are writable. The CLI adds
 * a worktree's shared git directory itself, so commits work.
 * "read-only": only the temp directory is. The CLI makes cwd and the shared git
 * directory writable by default, so both are denied explicitly; deny wins.
 */
function sandbox(request: AgentRequest, git: GitDirs | undefined): Options["sandbox"] {
  const temp = realpathSync(tmpdir());
  return {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    filesystem:
      request.access === "write"
        ? { allowWrite: [temp, ...packageCaches()] }
        : {
            allowWrite: [temp],
            denyWrite: [...new Set([request.cwd, realpathSync(request.cwd), ...(git ? [git.gitDir, git.commonDir] : [])])],
          },
    network: { allowLocalBinding: true },
  };
}

/**
 * SDK options for a request, minus the parts that need live objects (abort
 * controller, permission callback, MCP server).
 *
 * Settings and instructions: the CLI only reads CLAUDE.md files when the
 * "project" source is on, but that source also brings in the repository's
 * .claude/settings.json (hooks, permissions, env) and .mcp.json, which can run
 * commands unasked. `projectConfigRoot` separates the two: project settings,
 * .mcp.json and the .claude config trees are read from that directory instead
 * of cwd, while CLAUDE.md files still come from cwd. Pointing it at an empty
 * directory therefore keeps the instructions and drops the executable
 * configuration. "local" is left out for the same reason.
 *
 * `strictMcpConfig` also leaves out the user's own MCP servers and connectors:
 * nobody is there to approve their calls, and some reach outside cwd.
 */
export function claudeOptions(
  request: AgentRequest,
  context: { emptyConfigRoot: string; env: Record<string, string>; agentsMd?: string; git?: GitDirs },
): Options {
  const append = [context.agentsMd, request.systemPrompt].filter(Boolean).join("\n\n");
  const write = request.access === "write";
  const tools = write ? [...WRITE_TOOLS] : [...READ_ONLY_TOOLS];
  if (request.onQuestion) tools.push("AskUserQuestion");
  return {
    cwd: request.cwd,
    model: request.profile.model,
    effort: request.profile.effort,
    env: context.env,
    settingSources: ["user", "project"],
    projectConfigRoot: context.emptyConfigRoot,
    strictMcpConfig: true,
    systemPrompt: { type: "preset", preset: "claude_code", ...(append ? { append } : {}) },
    tools,
    // Explicit, so a defaultMode in the user's settings cannot widen a read-only run.
    permissionMode: write ? "acceptEdits" : "default",
    includePartialMessages: true,
    ...(request.resumeSession ? { resume: request.resumeSession } : {}),
    ...(request.outputSchema ? { outputFormat: { type: "json_schema", schema: request.outputSchema } } : {}),
    sandbox: sandbox(request, context.git),
  };
}

/**
 * The CLI reads AGENTS.md only where there is no CLAUDE.md. Returns the text to
 * add to the system prompt when a CLAUDE.md hides an AGENTS.md it does not cover.
 */
export function agentsMdPrompt(agentsMd: string | undefined, claudeMd: string | undefined): string | undefined {
  if (!agentsMd?.trim() || claudeMd === undefined) return undefined;
  if (claudeMd.includes("AGENTS.md") || claudeMd.trim() === agentsMd.trim()) return undefined;
  return `Instructions from this repository's AGENTS.md:\n\n${agentsMd.trim()}`;
}

async function readAgentsMd(cwd: string): Promise<string | undefined> {
  const read = (path: string) => readFile(join(cwd, path), "utf8").catch(() => undefined);
  const [agents, claude, nested] = await Promise.all([
    read("AGENTS.md"),
    read("CLAUDE.md"),
    read(".claude/CLAUDE.md"),
  ]);
  const found = [claude, nested].filter((text) => text !== undefined);
  return agentsMdPrompt(agents, found.length ? found.join("\n") : undefined);
}

// ───────────────────────────── Host tools ─────────────────────────────

/** Convert a JSON Schema for an object into the raw zod shape the SDK's tool() wants. */
export function zodShape(schema: HostTool["inputSchema"]): Record<string, z.ZodType> {
  const converted = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  if (!(converted instanceof z.ZodObject)) throw new Error("a tool's inputSchema must describe an object");
  return converted.shape as Record<string, z.ZodType>;
}

export async function callHostTool(hostTool: HostTool, args: unknown) {
  try {
    return { content: [{ type: "text" as const, text: await hostTool.execute(args) }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: errorMessage(error) }], isError: true };
  }
}

function hostServer(tools: HostTool[]) {
  return createSdkMcpServer({
    name: HOST_SERVER,
    alwaysLoad: true,
    tools: tools.map((t) => tool(t.name, t.description, zodShape(t.inputSchema), (args) => callHostTool(t, args))),
  });
}

// ───────────────────────────── Permissions ─────────────────────────────

/** AskUserQuestion input → our questions. Ids are positional, since the tool has none. */
export function toQuestions(input: Record<string, unknown>): Question[] {
  const raw = Array.isArray(input.questions) ? (input.questions as Record<string, unknown>[]) : [];
  return raw.map((q, i) => ({
    id: `q${i + 1}`,
    question: String(q.question ?? ""),
    ...(Array.isArray(q.options)
      ? {
          options: (q.options as Record<string, unknown>[]).map((o) => ({
            label: String(o.label ?? ""),
            ...(o.description ? { description: String(o.description) } : {}),
          })),
        }
      : {}),
    ...(q.multiSelect ? { multiSelect: true } : {}),
  }));
}

/** Our answers (keyed by question id) → AskUserQuestion's `answers` (keyed by question text). */
export function toAnswers(questions: Question[], answers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of questions) {
    const answer = answers[q.id];
    if (answer !== undefined) out[q.question] = answer;
  }
  return out;
}

/** True when `path` is inside `root` once symlinks in its existing part are resolved. */
export function isInside(root: string, path: string): boolean {
  let existing = resolve(root, path);
  const missing: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  const rel = relative(realpathSync(root), join(realpathSync(existing), ...missing));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep);
}

/**
 * Decides the calls the CLI would otherwise prompt a person for. Ordinary
 * reads, edits in cwd and sandboxed commands never get here.
 */
export function permissionCallback(request: AgentRequest): CanUseTool {
  const deny = (message: string) => ({ behavior: "deny" as const, message });
  const allow = { behavior: "allow" as const };
  return async (name, input) => {
    if (name === "AskUserQuestion") {
      const questions = toQuestions(input);
      const answers = await request.onQuestion?.(questions);
      if (!answers) return deny(DECLINED);
      return { behavior: "allow", updatedInput: { ...input, answers: toAnswers(questions, answers) } };
    }
    if (name.startsWith(`mcp__${HOST_SERVER}__`) || READ_TOOLS.includes(name)) return allow;
    // The sandbox asks about each new host a command connects to.
    if (name === "SandboxNetworkAccess") return allow;
    if (request.access === "read-only" && name === "Bash") {
      // Sandboxed commands run without asking; what asks may be bound for outside the sandbox.
      return deny("This command needs approval, which a read-only run cannot give. Use a simpler read-only command.");
    }
    if (request.access === "read-only") return deny(`${name} is not available: this run is read-only.`);
    if (name === "Edit" || name === "Write" || name === "NotebookEdit") {
      const path = input.file_path ?? input.notebook_path;
      if (typeof path !== "string" || !isInside(request.cwd, path)) {
        return deny(`Only files under ${request.cwd} may be changed.`);
      }
      // Hooks and config in .git would run outside the sandbox later.
      if (relative(request.cwd, resolve(request.cwd, path)).split(sep).includes(".git")) {
        return deny("Files under .git may not be edited directly; use git commands.");
      }
      return allow;
    }
    if (WRITE_TOOLS.includes(name)) return allow;
    return deny(`${name} is not available in this run.`);
  };
}

// ───────────────────────────── Messages ─────────────────────────────

/** One-line description of a tool call, from whichever input field says the most. */
export function summarizeToolInput(input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const fields = input as Record<string, unknown>;
  for (const key of ["command", "file_path", "notebook_path", "pattern", "url", "query", "description", "skill"]) {
    const value = fields[key];
    if (typeof value === "string" && value) return oneLine(value);
  }
  return Object.keys(fields).length ? oneLine(JSON.stringify(fields)) : "";
}

/** Events for one SDK message. Subagent text is left out: it is not addressed to the user. */
export function claudeEvents(message: SDKMessage): AgentEvent[] {
  switch (message.type) {
    case "stream_event": {
      const { event } = message;
      if (message.parent_tool_use_id || event.type !== "content_block_delta") return [];
      return event.delta.type === "text_delta" ? [{ type: "text-delta", text: event.delta.text }] : [];
    }
    case "assistant": {
      const events: AgentEvent[] = [];
      for (const block of message.message.content) {
        if (block.type === "text" && block.text && !message.parent_tool_use_id) {
          events.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use" && block.name !== "StructuredOutput") {
          const name = block.name.replace(`mcp__${HOST_SERVER}__`, "");
          events.push({ type: "tool", name, summary: summarizeToolInput(block.input) });
        }
      }
      return events;
    }
    case "system":
      if (message.subtype === "api_retry") {
        return [{ type: "status", message: `Retrying after ${message.error} (${message.attempt}/${message.max_retries})` }];
      }
      if (message.subtype === "compact_boundary") return [{ type: "status", message: "Compacted the conversation" }];
      return [];
    default:
      return [];
  }
}

export interface ClaudeState {
  sessionId?: string;
  model?: string;
  version?: string;
  /** Last main-loop assistant text, used when the run ends without a result message. */
  lastText: string;
  /** Structured cause attached to the last assistant message, e.g. "rate_limit". */
  apiError?: string;
  /** A plan limit refused a request. The run may still succeed on overage. */
  limitRejected: boolean;
  result?: SDKResultMessage;
  output?: unknown;
  /** Tokens counted from the stream, for runs that end without a result message. */
  streamed: Usage;
}

export function newClaudeState(): ClaudeState {
  return { lastText: "", limitRejected: false, streamed: { ...NO_USAGE } };
}

/** Fold one SDK message into the state. Returns an error when the run should be stopped now. */
export function applyClaudeMessage(state: ClaudeState, message: SDKMessage): AgentError | undefined {
  if ("session_id" in message && message.session_id) state.sessionId = message.session_id;
  if (message.type === "system" && message.subtype === "init") {
    state.model = message.model;
    state.version = message.claude_code_version;
    // User settings can supply a key too (env, apiKeyHelper), which would bill the API.
    if (message.apiKeySource !== "none" && message.apiKeySource !== "oauth") {
      return {
        kind: "auth",
        message: `Claude would use an API key (source: ${message.apiKeySource}). Remove it from your Claude settings and sign in with your plan.`,
      };
    }
  } else if (message.type === "system" && message.subtype === "api_retry" && message.usage_limit) {
    // The CLI can wait hours for a plan limit to reset; report it instead.
    const at = new Date(message.usage_limit.resets_at * 1000).toISOString();
    return { kind: "usage-limit", message: `Claude usage limit reached; it resets at ${at}.` };
  } else if (message.type === "rate_limit_event") {
    if (message.rate_limit_info.status === "rejected") state.limitRejected = true;
  } else if (message.type === "assistant" && !message.parent_tool_use_id) {
    state.apiError = message.error;
    if (message.message.model !== "<synthetic>") state.model = message.message.model;
    const text = message.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    if (text) state.lastText = text;
  } else if (message.type === "stream_event") {
    const { event } = message;
    if (event.type === "message_start") {
      const { usage } = event.message;
      state.streamed.inputTokens += usage.input_tokens;
      state.streamed.cacheReadTokens = (state.streamed.cacheReadTokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
      state.streamed.cacheWriteTokens = (state.streamed.cacheWriteTokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    } else if (event.type === "message_delta") {
      state.streamed.outputTokens += event.usage.output_tokens;
    }
  } else if (message.type === "result") {
    // A run with background tasks can end with several results; the last one counts.
    state.result = message;
    if (message.subtype === "success" && message.structured_output !== undefined) {
      state.output = message.structured_output;
    }
  }
  return undefined;
}

export function classifyClaudeError(cause: {
  apiError?: string;
  status?: number | null;
  limitRejected?: boolean;
  message: string;
}): AgentErrorKind {
  const { apiError, status, message } = cause;
  if (apiError === "rate_limit" || apiError === "billing_error" || status === 429) return "usage-limit";
  if (
    apiError === "authentication_failed" ||
    apiError === "oauth_org_not_allowed" ||
    apiError === "account_on_hold" ||
    apiError === "verification_required" ||
    status === 401
  ) {
    return "auth";
  }
  if (cause.limitRejected || USAGE_LIMIT_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix))) {
    return "usage-limit";
  }
  return classifyMessage(message);
}

/**
 * Totals for the whole session so far, earlier runs included. modelUsage covers
 * subagents and internal calls, unlike the result's own `usage`.
 */
export function sessionTotals(result: SDKResultMessage): Usage {
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: result.total_cost_usd };
  for (const model of Object.values(result.modelUsage)) {
    totals.inputTokens += model.inputTokens;
    totals.outputTokens += model.outputTokens;
    totals.cacheReadTokens += model.cacheReadInputTokens;
    totals.cacheWriteTokens += model.cacheCreationInputTokens;
  }
  return totals;
}

/** Usage of this run alone. */
export function claudeUsage(state: ClaudeState, resumed: boolean, ledger: UsageLedger): Usage {
  const { result } = state;
  if (!result) return state.streamed;
  return (
    ledger.record(result.session_id, resumed, sessionTotals(result)) ?? {
      // Main loop only, and no cost, rather than counting earlier runs again.
      inputTokens: result.usage.input_tokens,
      outputTokens: result.usage.output_tokens,
      cacheReadTokens: result.usage.cache_read_input_tokens,
      cacheWriteTokens: result.usage.cache_creation_input_tokens,
    }
  );
}

/**
 * Turn the folded state into a result. `failure` is what ended the run early:
 * an abort, a timeout, or an exception from the SDK.
 */
export function claudeResult(
  state: ClaudeState,
  request: Pick<AgentRequest, "outputSchema">,
  meta: { durationMs: number; usage: Usage },
  failure?: AgentError,
): AgentResult {
  const { result } = state;
  const text = (result?.subtype === "success" && !result.is_error && result.result) || state.lastText;
  const base = {
    text,
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(state.version ? { backendVersion: state.version } : {}),
    ...meta,
  };
  const fail = (kind: AgentErrorKind, message: string): AgentResult => ({ ok: false, error: { kind, message }, ...base });

  if (failure) return fail(failure.kind, failure.message);
  if (!result) return fail("failed", "Claude ended without a result.");
  if (result.subtype === "error_max_structured_output_retries") {
    return fail("invalid-output", result.errors.join("\n") || "Claude did not produce output matching the schema.");
  }
  if (result.subtype !== "success" || result.is_error) {
    const message = result.subtype === "success" ? result.result : result.errors.join("\n") || result.subtype;
    const status = result.subtype === "success" ? result.api_error_status : undefined;
    return fail(
      classifyClaudeError({ apiError: state.apiError, status, limitRejected: state.limitRejected, message }),
      message,
    );
  }
  if (!request.outputSchema) return { ok: true, ...base };
  if (state.output === undefined) return fail("invalid-output", "Claude finished without structured output.");
  const problem = checkOutput(state.output, request.outputSchema);
  if (problem) return fail("invalid-output", `Structured output does not match the schema: ${problem}`);
  return { ok: true, output: state.output, ...base };
}

// ───────────────────────────── Backend ─────────────────────────────

/** Path of the CLI binary that ships as a platform package next to the SDK. */
export function bundledClaudePath(): string | undefined {
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
  const platform = `${process.platform}-${process.arch}`;
  const binary = process.platform === "win32" ? "claude.exe" : "claude";
  for (const suffix of [platform, `${platform}-musl`]) {
    try {
      return sdkRequire.resolve(`@anthropic-ai/claude-agent-sdk-${suffix}/${binary}`);
    } catch {
      // Not installed for this platform; try the next name.
    }
  }
  return undefined;
}

/** Read the JSON that `claude auth status` prints. It is a local lookup, not a model call. */
export function claudeLogin(stdout: string): { ok: boolean; detail: string } {
  try {
    const status = JSON.parse(stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
    if (!status.loggedIn) return { ok: false, detail: "not signed in (run `claude auth login`)" };
    const plan = status.subscriptionType ? `, ${status.subscriptionType} plan` : "";
    return { ok: true, detail: `signed in via ${status.authMethod ?? "unknown method"}${plan}` };
  } catch {
    return { ok: true, detail: "sign-in state unknown" };
  }
}

export class ClaudeBackend implements Backend {
  readonly name = "claude" as const;

  private readonly ledger = new UsageLedger();

  /** `queryFn` is replaceable so tests can feed hand-built messages. */
  constructor(private readonly queryFn: (params: Parameters<typeof query>[0]) => AsyncIterable<SDKMessage> = query) {}

  async run(request: AgentRequest): Promise<AgentResult> {
    const started = Date.now();
    const state = newClaudeState();
    const limits = runLimits(request.signal, request.profile.timeoutMinutes);
    let emptyConfigRoot: string | undefined;
    let failure: AgentError | undefined;
    try {
      emptyConfigRoot = await mkdtemp(join(realpathSync(tmpdir()), "claude-config-"));
      const options: Options = {
        ...claudeOptions(request, {
          emptyConfigRoot,
          env: claudeEnv(process.env),
          agentsMd: await readAgentsMd(request.cwd),
          git: await gitDirs(request.cwd),
        }),
        abortController: limits.controller,
        canUseTool: permissionCallback(request),
        ...(request.tools?.length ? { mcpServers: { [HOST_SERVER]: hostServer(request.tools) } } : {}),
      };
      if (!limits.stopped()) {
        for await (const message of this.queryFn({ prompt: request.prompt, options })) {
          request.onRaw?.(message);
          const stop = applyClaudeMessage(state, message);
          if (stop) {
            limits.stop(stop);
            break;
          }
          for (const event of claudeEvents(message)) request.onEvent?.(event);
        }
      }
    } catch (error) {
      // After an error result the SDK also throws; the result says more.
      if (!state.result) {
        const message = errorMessage(error);
        failure = {
          kind: classifyClaudeError({ apiError: state.apiError, limitRejected: state.limitRejected, message }),
          message,
        };
      }
    } finally {
      limits.dispose();
      if (emptyConfigRoot) await rm(emptyConfigRoot, { recursive: true, force: true });
    }
    const usage = claudeUsage(state, request.resumeSession !== undefined, this.ledger);
    return claudeResult(state, request, { durationMs: Date.now() - started, usage }, limits.stopped() ?? failure);
  }

  async check(): Promise<{ ok: boolean; version?: string; detail: string }> {
    const path = bundledClaudePath();
    if (!path) {
      return { ok: false, detail: `No Claude CLI bundled for ${process.platform}-${process.arch}; run bun install.` };
    }
    const env = claudeEnv(process.env);
    const banner = await probe(path, ["--version"], env);
    const version = parseVersion(banner.stdout);
    if (!banner.ok || !version) return { ok: false, detail: `${path} --version failed: ${oneLine(banner.stderr)}` };
    const login = claudeLogin((await probe(path, ["auth", "status"], env)).stdout);
    return { ok: login.ok, version, detail: `bundled CLI at ${path}; ${login.detail}` };
  }
}
