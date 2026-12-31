/** Scripted backend for tests. */
import type { AgentRequest, AgentResult, Backend, Question, RoleName } from "../core/types.ts";
import { type AgentError, NO_USAGE, oneLine, runLimits } from "./shared.ts";

/**
 * What one call does: a partial result merged over the defaults, or a function
 * that returns one. The function may change files and run git in `request.cwd`.
 * `callIndex` counts the calls of that role from 0.
 */
export type FakeStep =
  | Partial<AgentResult>
  | ((
      request: AgentRequest,
      callIndex: number,
    ) => Partial<AgentResult> | undefined | Promise<Partial<AgentResult> | undefined>);

/**
 * Steps per role. An array gives one step per call, and calling the role more
 * often than that throws. A single step (no array) answers every call. A role
 * that is not listed throws when called.
 */
export type FakeScript = Partial<Record<RoleName, FakeStep | FakeStep[]>>;

/**
 * A backend that follows a script instead of calling a model.
 *
 * @example
 * const fake = new FakeBackend({
 *   worker: [
 *     // First call: act like an agent that edits and commits.
 *     async ({ cwd }) => {
 *       await Bun.write(`${cwd}/hello.txt`, "hi");
 *       await Bun.$`git add -A && git commit -qm "Add hello"`.cwd(cwd);
 *       return { output: { summary: "added", tasks: [], concerns: [], complete: true } };
 *     },
 *     // Second call: hit the plan limit.
 *     { error: { kind: "usage-limit", message: "limit reached" } },
 *   ],
 *   // Every call: use a host tool and ask a question.
 *   planner: async (request) => {
 *     const reply = await FakeBackend.callTool(request, "propose_plan", { epics: [] });
 *     const answers = await FakeBackend.ask(request, [{ id: "q1", question: "Which one?" }]);
 *     return { text: `${reply} ${answers?.q1 ?? "declined"}` };
 *   },
 * });
 * // …run the code under test, then:
 * expect(fake.callsFor("worker")).toHaveLength(2);
 * expect(fake.calls[0]?.prompt).toContain("Add hello");
 *
 * Defaults: `ok` is true unless `error` is set, `text` is "", `sessionId` is the
 * resumed session or `fake-<role>-<callIndex>`, `model` is the profile's. A
 * request with an outputSchema whose step gives no `output` fails with
 * `invalid-output`, as it would with a real backend. An exception thrown by a
 * step rejects run(), so failed expectations inside steps reach the test.
 */
export class FakeBackend implements Backend {
  readonly name = "fake" as const;
  /** Every request received, in order. */
  readonly calls: AgentRequest[] = [];

  constructor(private readonly script: FakeScript = {}) {}

  callsFor(role: RoleName): AgentRequest[] {
    return this.calls.filter((call) => call.role === role);
  }

  /** For use inside a step: call one of the request's host tools, as the agent would. */
  static async callTool(request: AgentRequest, name: string, args: unknown = {}): Promise<string> {
    const tool = request.tools?.find((t) => t.name === name);
    if (!tool) {
      const offered = request.tools?.map((t) => t.name).join(", ") || "none";
      throw new Error(`FakeBackend: the ${request.role} request has no tool "${name}" (offered: ${offered})`);
    }
    request.onEvent?.({ type: "tool", name, summary: oneLine(JSON.stringify(args) ?? "") });
    const result = await tool.execute(args);
    request.onRaw?.({ type: "fake.tool", name, args, result });
    return result;
  }

  /** For use inside a step: ask the host. Null when questions are declined or not supported. */
  static async ask(request: AgentRequest, questions: Question[]): Promise<Record<string, string> | null> {
    const answers = (await request.onQuestion?.(questions)) ?? null;
    request.onRaw?.({ type: "fake.question", questions, answers });
    return answers;
  }

  async run(request: AgentRequest): Promise<AgentResult> {
    const started = Date.now();
    const { role } = request;
    const callIndex = this.callsFor(role).length;
    this.calls.push(request);
    const step = this.stepFor(role, callIndex);

    const sessionId = request.resumeSession ?? `fake-${role}-${callIndex}`;
    const finish = (partial: Partial<AgentResult>): AgentResult => ({
      ok: !partial.error,
      text: "",
      sessionId,
      model: request.profile.model,
      backendVersion: "fake",
      usage: { ...NO_USAGE },
      durationMs: Date.now() - started,
      ...partial,
    });

    const limits = runLimits(request.signal, request.profile.timeoutMinutes);
    try {
      const early = limits.stopped();
      if (early) return finish({ error: early });
      request.onRaw?.({ type: "fake.start", role, callIndex, sessionId });
      request.onEvent?.({ type: "status", message: `fake ${role} call ${callIndex}` });

      const stopped = new Promise<{ error: AgentError }>((resolve) => {
        limits.controller.signal.addEventListener("abort", () => {
          const error = limits.stopped();
          if (error) resolve({ error });
        });
      });
      const work = typeof step === "function" ? Promise.resolve(step(request, callIndex)) : Promise.resolve(step);
      const partial = (await Promise.race([work, stopped])) ?? {};

      let result = finish(partial);
      if (result.ok && request.outputSchema && result.output === undefined) {
        const message = `FakeBackend: ${role} call ${callIndex} has an outputSchema but its step gave no output`;
        result = finish({ ...partial, ok: false, error: { kind: "invalid-output", message } });
      }
      if (result.text) request.onEvent?.({ type: "text", text: result.text });
      request.onRaw?.({ type: "fake.result", result });
      return result;
    } finally {
      limits.dispose();
    }
  }

  async check(): Promise<{ ok: boolean; version?: string; detail: string }> {
    return { ok: true, version: "fake", detail: "scripted backend for tests" };
  }

  private stepFor(role: RoleName, callIndex: number): FakeStep {
    const steps = this.script[role];
    if (steps === undefined) throw new Error(`FakeBackend: the script has no steps for role "${role}"`);
    if (!Array.isArray(steps)) return steps;
    const step = steps[callIndex];
    if (step === undefined) {
      throw new Error(
        `FakeBackend: role "${role}" was called ${callIndex + 1} times but the script has ${steps.length} step(s)`,
      );
    }
    return step;
  }
}
