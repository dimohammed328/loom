/** Grooming sessions: a chat with the planner role that ends in an applied plan. */
import {
  type AgentEvent,
  type App,
  type Config,
  type HostTool,
  LoomError,
  type Plan,
  type PlanError,
  type Question,
  type RunHandle,
} from "../core/types.ts";
import { normalizePlan } from "../core/plan.ts";
import { PLAN_SCHEMA } from "../core/schemas.ts";
import { plannerVars } from "../planning.ts";
import type { ServerDeps } from "./deps.ts";
import type { ApplyResponse, GroomEntry, GroomSnapshot, GroomSummary, GroomUpdate, Proposal } from "./protocol.ts";

const TOOL_DESCRIPTION = [
  "Show a plan to the owner. They see it on a web page next to this chat, as a structure they can edit, comment on, and approve.",
  "Call this as soon as you have a plan, instead of writing the plan out in a message, and call it again with the whole plan after every revision.",
  "Nothing is created until the owner approves it on the page. If the plan has errors they are returned to you: correct them and call this again.",
].join(" ");

/** Omit that keeps the members of the entry union apart. */
type NewEntry = GroomEntry extends infer E ? (E extends GroomEntry ? Omit<E, "id" | "at"> : never) : never;

interface GroomHost {
  app: App;
  deps: ServerDeps;
  publish(sessionId: string, update: GroomUpdate): void;
  /** The set of sessions, or something shown in the list, changed. */
  onListChanged(): void;
  onItemsCreated(project: string, ids: string[]): void;
}

export const planErrorsText = (errors: PlanError[]): string =>
  errors.map((e) => `- ${e.path || "(plan)"}: ${e.message} [${e.code}]`).join("\n");

const titleFrom = (text: string): string => {
  const line = text.trim().split("\n")[0]!;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

class GroomSession {
  readonly createdAt = new Date().toISOString();
  private updatedAt = this.createdAt;
  private title = "New session";
  private state: GroomSummary["state"] = "idle";
  private readonly entries: GroomEntry[] = [];
  private proposal?: Proposal;
  private agentSession?: string;
  private turn?: { controller: AbortController; done: Promise<void> };
  private openQuestion?: { entryId: string; resolve: (answers: Record<string, string> | null) => void };
  /** Things that happened on the page, told to the agent with the next message. */
  private readonly notices: string[] = [];
  private applying = false;
  private nextEntry = 1;

  constructor(
    private readonly host: GroomHost,
    readonly project: string,
    private readonly cwd: string,
    private readonly config: Config,
    private readonly run: RunHandle,
  ) {}

  get id(): string {
    return this.run.record.id;
  }

  summary(): GroomSummary {
    return {
      id: this.id,
      project: this.project,
      title: this.title,
      state: this.state,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      hasProposal: this.proposal !== undefined && !this.proposal.applied,
    };
  }

  snapshot(): GroomSnapshot {
    return { ...this.summary(), entries: this.entries, proposal: this.proposal };
  }

  // ── owner actions ──

  send(text: string): void {
    if (typeof text !== "string" || !text.trim()) throw new LoomError("invalid", "the message is empty");
    this.assertIdle();
    this.add({ kind: "user", text });
    this.startTurn(text);
  }

  /** Send the owner's edited plan and a note back to the agent. */
  revise(plan: unknown, note: string): void {
    this.assertIdle();
    if (!this.proposal) throw new LoomError("conflict", "there is no plan to change yet");
    const edited = this.ownPlan(plan);
    const changed = !Bun.deepEquals(edited, this.proposal.plan);
    if (!changed && !note?.trim()) throw new LoomError("invalid", "say what to change, or edit the plan first");
    const parts: string[] = [];
    if (changed) {
      this.proposal = { ...this.proposal, plan: edited, by: "user", applied: false };
      parts.push(
        `I edited the plan on the page. This is the current version; build on it and keep my edits:\n\n\`\`\`json\n${JSON.stringify(edited, null, 2)}\n\`\`\``,
      );
    }
    parts.push(note?.trim() || "Check my edits and propose the plan again with anything that needs adjusting.");
    this.add({ kind: "user", text: note?.trim() || "Edited the plan.", ...(changed && { editedPlan: true }) });
    this.startTurn(parts.join("\n\n"));
  }

  answer(entryId: string, answers: Record<string, string> | null): void {
    const open = this.openQuestion;
    if (!open || open.entryId !== entryId) throw new LoomError("conflict", "this question is no longer open");
    this.closeQuestion(answers);
    this.setState("working");
  }

  interrupt(): void {
    this.closeQuestion(null);
    this.turn?.controller.abort();
  }

  async validate(plan: unknown): Promise<ApplyResponse> {
    return this.host.app.store.apply(this.ownPlan(plan), { dryRun: true });
  }

  async approve(plan: unknown, ready: boolean): Promise<ApplyResponse> {
    if (this.state === "closed") throw new LoomError("conflict", "this session has ended");
    if (!this.proposal) throw new LoomError("conflict", "there is no plan to approve yet");
    if (this.proposal.applied || this.applying) throw new LoomError("conflict", "this plan is already approved");
    const { store } = this.host.app;
    const final = plan === undefined ? this.proposal.plan : this.ownPlan(plan);
    this.applying = true;
    try {
      const result = await store.apply(final);
      if (!result.ok) return result;
      this.proposal = { ...this.proposal, plan: final, applied: true };
      const created = [];
      for (const { ref, id } of result.created) {
        const item = ready ? await store.updateItem(id, { status: "ready" }) : await store.requireItem(id);
        created.push({ ref, id, title: item.title });
      }
      this.notices.push(
        `The owner approved the plan. These items now exist${ready ? " and are ready to run" : " as drafts"} ` +
          `(use the ids in dependsOn or parent if you plan follow-up work):\n${created
            .map((c) => `- ${c.ref} → ${c.id}: ${c.title}`)
            .join("\n")}`,
      );
      this.add({ kind: "applied", created, ready });
      this.publishSession();
      const ids = created.map((c) => c.id);
      this.host.onItemsCreated(this.project, ids);
      return { ...result, ready: ready ? ids : [] };
    } finally {
      this.applying = false;
    }
  }

  async close(): Promise<void> {
    if (this.state === "closed") return;
    const interrupted = this.turn !== undefined;
    this.interrupt();
    await this.turn?.done;
    if (this.summary().state === "closed") return;
    this.setState("closed");
    await this.run.finish(interrupted ? "aborted" : "done");
  }

  // ── turns ──

  private assertIdle(): void {
    if (this.state === "closed") throw new LoomError("conflict", "this session has ended");
    if (this.turn) throw new LoomError("conflict", "the agent is still working; stop it first");
  }

  private startTurn(text: string): void {
    if (this.title === "New session") this.title = titleFrom(text);
    const prompt = [...this.notices.splice(0).map((notice) => `[${notice}]`), text].join("\n\n");
    const controller = new AbortController();
    this.turn = { controller, done: Promise.resolve() };
    this.setState("working");
    this.turn.done = this.runTurn(prompt, controller.signal);
  }

  private async runTurn(prompt: string, signal: AbortSignal): Promise<void> {
    const { app, deps } = this.host;
    const firstEntry = this.entries.length;
    try {
      const { result } = await deps.invokeRole(
        {
          prompts: app.prompts,
          backends: app.backends,
          run: this.run,
          config: this.config,
          cwd: this.cwd,
          signal,
          onAgentEvent: (_role, event) => {
            if (!signal.aborted) this.onAgentEvent(event);
          },
        },
        "planner",
        await plannerVars(app, this.project, this.config, "tool"),
        {
          access: "read-only",
          userPrompt: prompt,
          resumeSession: this.agentSession,
          tools: [this.proposeTool()],
          onQuestion: (questions) => this.ask(questions, signal),
        },
      );
      this.agentSession = result.sessionId ?? this.agentSession;
      this.endStreaming();
      if (signal.aborted) this.add({ kind: "error", text: "Stopped." });
      else if (!result.ok) this.add({ kind: "error", text: result.error?.message ?? "The agent failed." });
      else if (result.text && !this.entries.slice(firstEntry).some((entry) => entry.kind === "assistant")) {
        this.add({ kind: "assistant", text: result.text });
      }
    } catch (error) {
      this.endStreaming();
      this.add({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      this.closeQuestion(null);
      this.turn = undefined;
      this.setState("idle");
    }
  }

  private onAgentEvent(event: AgentEvent): void {
    const last = this.entries.at(-1);
    switch (event.type) {
      case "text-delta":
        if (last?.kind === "assistant" && last.streaming) {
          last.text += event.text;
          this.host.publish(this.id, { op: "delta", entryId: last.id, text: event.text });
        } else {
          this.add({ kind: "assistant", text: event.text, streaming: true });
        }
        break;
      case "text":
        if (last?.kind === "assistant" && last.streaming) {
          last.text = event.text;
          this.endStreaming();
        } else {
          this.add({ kind: "assistant", text: event.text });
        }
        break;
      case "tool": {
        this.endStreaming();
        const isProposal = /propose_plan$/.test(event.name);
        const step = { name: isProposal ? "propose_plan" : event.name, summary: isProposal ? "" : event.summary };
        if (last?.kind === "activity") {
          last.steps.push(step);
          this.publishEntry(last);
        } else {
          this.add({ kind: "activity", steps: [step] });
        }
        break;
      }
      case "status":
        break;
    }
  }

  private proposeTool(): HostTool {
    return {
      name: "propose_plan",
      description: TOOL_DESCRIPTION,
      inputSchema: PLAN_SCHEMA,
      execute: async (args) => {
        const plan = this.ownPlan(args);
        const result = await this.host.app.store.apply(plan, { dryRun: true });
        if (!result.ok) {
          return `The plan has errors and was not shown to the owner. Correct them and call propose_plan again:\n${planErrorsText(result.errors)}`;
        }
        this.endStreaming();
        const revision = (this.proposal?.revision ?? 0) + 1;
        this.proposal = { plan, revision, by: "agent", applied: false };
        this.add({ kind: "proposal", revision });
        this.publishSession();
        return "The plan is now on the owner's page and they are reviewing it. End your turn with a short note on anything they should look at; they will reply or approve.";
      },
    };
  }

  /** A session plans for one project, whatever the plan says. */
  private ownPlan(input: unknown): Plan {
    const plan = normalizePlan(input);
    return typeof plan === "object" && plan !== null && !Array.isArray(plan) ? { ...plan, project: this.project } : plan;
  }

  private ask(questions: Question[], signal: AbortSignal): Promise<Record<string, string> | null> {
    if (signal.aborted) return Promise.resolve(null);
    this.closeQuestion(null);
    this.endStreaming();
    const entry = this.add({ kind: "question", questions, state: "open" });
    this.setState("waiting");
    return new Promise((resolve) => {
      this.openQuestion = { entryId: entry.id, resolve };
    });
  }

  private closeQuestion(answers: Record<string, string> | null): void {
    const open = this.openQuestion;
    if (!open) return;
    this.openQuestion = undefined;
    const entry = this.entries.find((e) => e.id === open.entryId);
    if (entry?.kind === "question") {
      entry.state = answers ? "answered" : "declined";
      if (answers) entry.answers = answers;
      this.publishEntry(entry);
    }
    open.resolve(answers);
  }

  // ── state and publishing ──

  private add(entry: NewEntry): GroomEntry {
    const full = { ...entry, id: `e${this.nextEntry++}`, at: new Date().toISOString() } as GroomEntry;
    this.entries.push(full);
    this.updatedAt = full.at;
    this.publishEntry(full);
    return full;
  }

  private endStreaming(): void {
    const last = this.entries.at(-1);
    if (last?.kind !== "assistant" || !last.streaming) return;
    delete last.streaming;
    this.publishEntry(last);
  }

  private publishEntry(entry: GroomEntry): void {
    this.host.publish(this.id, { op: "entry", entry });
  }

  private setState(state: GroomSummary["state"]): void {
    this.state = state;
    this.publishSession();
  }

  private publishSession(): void {
    this.host.publish(this.id, { op: "session", summary: this.summary(), proposal: this.proposal });
    this.host.onListChanged();
  }
}

export class Groomer {
  private readonly sessions = new Map<string, GroomSession>();

  constructor(private readonly host: GroomHost) {}

  async create(project: string, message?: string): Promise<GroomSnapshot> {
    const { store, runlog } = this.host.app;
    if (!(await store.getProject(project))) throw new LoomError("not-found", `no project named "${project}"`);
    const cwd = await store.getCheckout(project);
    if (!cwd) {
      throw new LoomError("conflict", `"${project}" has no checkout on this machine; run \`loom project add\` inside it`);
    }
    const config = await this.host.app.resolveConfig(undefined, project);
    const run = await runlog.start({ kind: "groom", project, config });
    const session = new GroomSession(this.host, project, cwd, config, run);
    this.sessions.set(session.id, session);
    if (message?.trim()) session.send(message);
    this.host.onListChanged();
    return session.snapshot();
  }

  list(): GroomSummary[] {
    return [...this.sessions.values()]
      .map((session) => session.summary())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): GroomSession {
    const session = this.sessions.get(id);
    if (!session) throw new LoomError("not-found", "this grooming session is not open in this server");
    return session;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  async close(id: string): Promise<void> {
    await this.get(id).close();
  }

  async stop(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.close()));
  }
}
