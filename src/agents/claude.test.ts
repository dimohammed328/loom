import { afterAll, beforeAll, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent, AgentRequest } from "../core/types.ts";
import {
  agentsMdPrompt,
  bundledClaudePath,
  callHostTool,
  ClaudeBackend,
  claudeEnv,
  claudeEvents,
  claudeLogin,
  claudeOptions,
  classifyClaudeError,
  isInside,
  permissionCallback,
  toAnswers,
  toQuestions,
  zodShape,
} from "./claude.ts";

let cwd: string;
beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "claude-test-"));
});
afterAll(() => rm(cwd, { recursive: true, force: true }));

function request(over: Partial<AgentRequest> = {}): AgentRequest {
  return {
    role: "worker",
    profile: { backend: "claude", model: "claude-sonnet-5-6", effort: "max", prompt: "worker", timeoutMinutes: 1 },
    prompt: "go",
    cwd,
    access: "write",
    ...over,
  };
}

// Hand-built messages carry only the fields the backend reads.
const msg = (value: object) => ({ session_id: "s1", ...value }) as unknown as SDKMessage;
const init = msg({ type: "system", subtype: "init", model: "m-init", claude_code_version: "2.1.358", apiKeySource: "none" });
const assistant = (content: object[], over: object = {}) =>
  msg({ type: "assistant", parent_tool_use_id: null, message: { model: "m-ran", content }, ...over });
const totals = (n: number) => ({
  total_cost_usd: n / 10,
  usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  modelUsage: {
    a: { inputTokens: n, outputTokens: n, cacheReadInputTokens: n, cacheCreationInputTokens: 0 },
    b: { inputTokens: n, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: n },
  },
});
const success = (over: object = {}) =>
  msg({ type: "result", subtype: "success", is_error: false, result: "done", ...totals(1), ...over });

/** A backend whose SDK yields `messages`, then throws if given an error. */
function backend(messages: SDKMessage[], error?: Error) {
  const seen: { options?: Options } = {};
  const instance = new ClaudeBackend(async function* (params) {
    seen.options = params.options;
    yield* messages;
    if (error) throw error;
  });
  return { instance, seen };
}

const context = { emptyConfigRoot: "/empty", env: {} };

test("claudeEnv strips API credentials and keeps the plan token", () => {
  const env = { ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", CLAUDECODE: "1", CLAUDE_CODE_OAUTH_TOKEN: "o", PATH: "/bin" };
  expect(claudeEnv(env)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "o", PATH: "/bin" });
});

test("read-only options add a shell that can write only the temp directory", () => {
  const git = { gitDir: "/main/.git/worktrees/w", commonDir: "/main/.git" };
  const options = claudeOptions(request({ access: "read-only" }), { ...context, git });
  expect(options.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
  expect(options.permissionMode).toBe("default");
  expect(options.sandbox).toMatchObject({ enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
  expect(options.sandbox?.filesystem?.allowWrite).toEqual([realpathSync(tmpdir())]);
  expect(options.sandbox?.filesystem?.denyWrite).toEqual(
    expect.arrayContaining([cwd, realpathSync(cwd), git.gitDir, git.commonDir]),
  );
});

test("write options edit without prompting and sandbox commands", () => {
  const options = claudeOptions(request(), context);
  expect(options.tools).toContain("Bash");
  expect(options.tools).not.toContain("AskUserQuestion");
  expect(options.permissionMode).toBe("acceptEdits");
  expect(options.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
  expect(options.sandbox?.filesystem?.denyWrite).toBeUndefined();
});

test("project settings come from an empty directory", () => {
  const options = claudeOptions(request(), context);
  expect(options.settingSources).toEqual(["user", "project"]);
  expect(options.projectConfigRoot).toBe("/empty");
  expect(options.strictMcpConfig).toBe(true);
});

test("maps profile, system prompt, schema, resume, and questions", () => {
  const options = claudeOptions(
    request({ systemPrompt: "SYS", outputSchema: { type: "object" }, resumeSession: "s9", onQuestion: async () => null }),
    { ...context, agentsMd: "AG" },
  );
  expect(options).toMatchObject({
    model: "claude-sonnet-5-6",
    effort: "max",
    resume: "s9",
    systemPrompt: { type: "preset", preset: "claude_code", append: "AG\n\nSYS" },
    outputFormat: { type: "json_schema", schema: { type: "object" } },
  });
  expect(options.tools).toContain("AskUserQuestion");
});

test("AGENTS.md is added only when a CLAUDE.md hides it", () => {
  expect(agentsMdPrompt("rules", undefined)).toBeUndefined();
  expect(agentsMdPrompt("rules", "other")).toContain("rules");
  expect(agentsMdPrompt("rules", "@AGENTS.md")).toBeUndefined();
  expect(agentsMdPrompt("rules", "rules\n")).toBeUndefined();
  expect(agentsMdPrompt(undefined, "x")).toBeUndefined();
});

test("zodShape keeps optionality and rejects non-objects", () => {
  const shape = zodShape({ type: "object", properties: { sql: { type: "string" }, n: { type: "integer" } }, required: ["sql"] });
  expect(shape.sql?.safeParse(undefined).success).toBe(false);
  expect(shape.n?.safeParse(undefined).success).toBe(true);
  expect(() => zodShape({ type: "string" })).toThrow("object");
});

test("a failing host tool becomes a tool error", async () => {
  const base = { name: "t", description: "", inputSchema: {} };
  expect(await callHostTool({ ...base, execute: async () => "ok" }, {})).toEqual({ content: [{ type: "text", text: "ok" }] });
  const failing = { ...base, execute: () => Promise.reject(new Error("boom")) };
  expect(await callHostTool(failing, {})).toMatchObject({ isError: true });
});

const asked = {
  questions: [{ question: "Which?", header: "h", options: [{ label: "A", description: "first" }, { label: "B" }], multiSelect: true }],
};
const decide = (over: Partial<AgentRequest>, name: string, input: Record<string, unknown>) =>
  permissionCallback(request(over))(name, input, {} as Parameters<ReturnType<typeof permissionCallback>>[2]);

test("questions map both ways", () => {
  const questions = toQuestions(asked);
  expect(questions).toEqual([
    { id: "q1", question: "Which?", options: [{ label: "A", description: "first" }, { label: "B" }], multiSelect: true },
  ]);
  expect(toAnswers(questions, { q1: "A, B", q7: "x" })).toEqual({ "Which?": "A, B" });
});

test("AskUserQuestion is answered or declined", async () => {
  expect(await decide({ onQuestion: async () => ({ q1: "A" }) }, "AskUserQuestion", asked)).toEqual({
    behavior: "allow",
    updatedInput: { ...asked, answers: { "Which?": "A" } },
  });
  expect(await decide({ onQuestion: async () => null }, "AskUserQuestion", asked)).toMatchObject({ behavior: "deny" });
  expect(await decide({}, "AskUserQuestion", asked)).toMatchObject({ behavior: "deny" });
});

test("permissions follow access and stay inside cwd", async () => {
  const behavior = async (...args: Parameters<typeof decide>) => (await decide(...args))?.behavior;
  const readOnly = { access: "read-only" as const };
  expect(await behavior(readOnly, "mcp__host__query", {})).toBe("allow");
  expect(await behavior(readOnly, "Read", { file_path: "/etc/hosts" })).toBe("allow");
  expect(await behavior(readOnly, "Write", { file_path: join(cwd, "a") })).toBe("deny");
  // Sandboxed commands never ask, so one that does is refused.
  expect(await behavior(readOnly, "Bash", { command: "ls" })).toBe("deny");
  expect(await behavior(readOnly, "SandboxNetworkAccess", { host: "x" })).toBe("allow");
  expect(await behavior({}, "Bash", { command: "ls" })).toBe("allow");
  expect(await behavior({}, "SandboxNetworkAccess", { host: "x" })).toBe("allow");
  expect(await behavior({}, "Write", { file_path: join(cwd, "new/a") })).toBe("allow");
  expect(await behavior({}, "Edit", { file_path: join(cwd, "../a") })).toBe("deny");
  expect(await behavior({}, "Write", { file_path: join(cwd, ".git/hooks/x") })).toBe("deny");
  expect(await behavior({}, "mcp__other__send", {})).toBe("deny");
});

test("isInside sees through symlinks", async () => {
  await mkdir(join(cwd, "root"));
  await symlink(tmpdir(), join(cwd, "root/link"));
  expect(isInside(join(cwd, "root"), "x/y")).toBe(true);
  expect(isInside(join(cwd, "root"), "..x")).toBe(true);
  expect(isInside(join(cwd, "root"), join(cwd, "root/link/x"))).toBe(false);
  expect(isInside(join(cwd, "root"), join(cwd, "rootless"))).toBe(false);
});

test("messages become events, without subagent text", () => {
  const delta = { type: "content_block_delta", delta: { type: "text_delta", text: "he" } };
  expect(claudeEvents(msg({ type: "stream_event", parent_tool_use_id: null, event: delta }))).toEqual([
    { type: "text-delta", text: "he" },
  ]);
  expect(claudeEvents(msg({ type: "stream_event", parent_tool_use_id: "t", event: delta }))).toEqual([]);
  const content = [
    { type: "text", text: "hello" },
    { type: "tool_use", name: "Bash", input: { command: "ls\n -la", description: "List" } },
    { type: "tool_use", name: "mcp__host__query_runs", input: { sql: "select 1" } },
    { type: "tool_use", name: "StructuredOutput", input: {} },
  ];
  const tools: AgentEvent[] = [
    { type: "tool", name: "Bash", summary: "ls -la" },
    { type: "tool", name: "query_runs", summary: '{"sql":"select 1"}' },
  ];
  expect(claudeEvents(assistant(content))).toEqual([{ type: "text", text: "hello" }, ...tools]);
  expect(claudeEvents(assistant(content, { parent_tool_use_id: "t" }))).toEqual(tools);
});

test.each([
  [{ apiError: "rate_limit", message: "x" }, "usage-limit"],
  [{ status: 429, message: "x" }, "usage-limit"],
  [{ limitRejected: true, message: "x" }, "usage-limit"],
  [{ message: "You're out of extra usage" }, "usage-limit"],
  [{ apiError: "authentication_failed", message: "x" }, "auth"],
  [{ status: 401, message: "x" }, "auth"],
  [{ apiError: "overloaded", message: "Overloaded" }, "failed"],
] as const)("classifyClaudeError(%p) is %p", (cause, kind) => {
  expect(classifyClaudeError(cause)).toBe(kind);
});

test("a successful run fills the result and forwards raw messages", async () => {
  const raw: unknown[] = [];
  const messages = [init, assistant([{ type: "text", text: "done" }]), success()];
  const { instance, seen } = backend(messages);
  const result = await instance.run(request({ onRaw: (m) => raw.push(m) }));
  expect(result).toMatchObject({
    ok: true,
    text: "done",
    sessionId: "s1",
    model: "m-ran",
    backendVersion: "2.1.358",
    usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, costUsd: 0.1 },
  });
  expect(raw).toEqual(messages);
  // The empty config directory is gone afterwards.
  expect(await Bun.file(seen.options!.projectConfigRoot!).exists()).toBe(false);
});

test("a resumed run reports only its own usage", async () => {
  const messages = [init, success()];
  const { instance } = backend(messages);
  await instance.run(request());
  messages[1] = success(totals(4));
  const resumed = await instance.run(request({ resumeSession: "s1" }));
  expect(resumed.usage).toMatchObject({ inputTokens: 6, outputTokens: 3 });
  const elsewhere = await backend(messages).instance.run(request({ resumeSession: "s1" }));
  expect(elsewhere.usage).toMatchObject({ inputTokens: 1, outputTokens: 1 });
  expect(elsewhere.usage.costUsd).toBeUndefined();
});

test("structured output is returned, required, and checked", async () => {
  const outputSchema = { type: "object", properties: { a: { type: "number" } }, required: ["a"] };
  const run = (...messages: SDKMessage[]) => backend([init, ...messages]).instance.run(request({ outputSchema }));
  expect(await run(success({ structured_output: { a: 1 } }))).toMatchObject({ ok: true, output: { a: 1 } });
  expect((await run(success())).error?.kind).toBe("invalid-output");
  expect((await run(success({ structured_output: { a: "x" } }))).error?.kind).toBe("invalid-output");
  const retries = { subtype: "error_max_structured_output_retries", is_error: true, errors: ["gave up"] };
  expect((await run(success(retries))).error).toEqual({ kind: "invalid-output", message: "gave up" });
});

test("an error result wins over the exception that follows it", async () => {
  const messages = [
    init,
    assistant([{ type: "text", text: "limit" }], { error: "rate_limit", message: { model: "<synthetic>", content: [] } }),
    success({ is_error: true, api_error_status: 429, result: "You've hit your session limit" }),
  ];
  const result = await backend(messages, new Error("exited with code 1")).instance.run(request());
  expect(result).toMatchObject({
    ok: false,
    model: "m-init",
    error: { kind: "usage-limit", message: "You've hit your session limit" },
  });
});

test("an exception without a result is classified", async () => {
  expect((await backend([], new Error("Not logged in")).instance.run(request())).error?.kind).toBe("auth");
  expect((await backend([], new Error("spawn failed")).instance.run(request())).error?.kind).toBe("failed");
  expect((await backend([init]).instance.run(request())).error?.message).toContain("without a result");
});

test("stops at once on an API key or a wait for the plan limit", async () => {
  const keyed = msg({ type: "system", subtype: "init", model: "m", claude_code_version: "1", apiKeySource: "apiKeyHelper" });
  expect((await backend([keyed, success()]).instance.run(request())).error?.kind).toBe("auth");
  const waiting = msg({ type: "system", subtype: "api_retry", error: "rate_limit", usage_limit: { resets_at: 1_800_000_000 } });
  const limited = await backend([init, waiting, success()]).instance.run(request());
  expect(limited.error).toMatchObject({ kind: "usage-limit", message: expect.stringContaining("2027-01-15") });
});

test("abort and timeout stop the run and keep the tokens seen so far", async () => {
  const hanging = () =>
    new ClaudeBackend(async function* ({ options }) {
      yield init;
      yield msg({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 1 } } },
      });
      await new Promise((_, reject) => {
        options!.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted by user")));
      });
    });
  const controller = new AbortController();
  const running = hanging().run(request({ signal: controller.signal, onRaw: () => setTimeout(() => controller.abort(), 5) }));
  expect(await running).toMatchObject({ ok: false, error: { kind: "aborted" }, sessionId: "s1", usage: { inputTokens: 7 } });
  const profile = { ...request().profile, timeoutMinutes: 0.0005 };
  expect((await hanging().run(request({ profile }))).error?.kind).toBe("timeout");
  const early = backend([init, success()]);
  expect((await early.instance.run(request({ signal: AbortSignal.abort() }))).error?.kind).toBe("aborted");
  expect(early.seen.options).toBeUndefined();
});

test("claudeLogin reads the auth status", () => {
  expect(claudeLogin('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}')).toEqual({
    ok: true,
    detail: "signed in via claude.ai, max plan",
  });
  expect(claudeLogin('{"loggedIn":false}').ok).toBe(false);
  expect(claudeLogin("garbage")).toEqual({ ok: true, detail: "sign-in state unknown" });
});

test("the SDK's bundled CLI is found", async () => {
  const path = bundledClaudePath();
  expect(path && (await Bun.file(path).exists())).toBe(true);
});
