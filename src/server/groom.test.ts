import { expect, test } from "bun:test";
import type { HostTool, PlanItem } from "../core/types.ts";
import type { GroomEntry, GroomSnapshot, ServerMessage } from "./protocol.ts";
import { type InvokeArgs, invokeStub, type TestSocket, useServer } from "./testing.ts";

const t = useServer();

const story = (ref: string, extra: Partial<PlanItem> = {}) => ({
  ref,
  type: "story",
  title: `Story ${ref}`,
  body: "",
  criteria: [{ text: "works", kind: "judged", command: "" }],
  tasks: [],
  dependsOn: [],
  children: [],
  ...extra,
});
const plan = (...items: object[]) => ({ project: "wrong", parent: "", items });

const propose = (args: InvokeArgs, value: unknown) =>
  (args[3].tools as HostTool[]).find((tool) => tool.name === "propose_plan")!.execute(value);

async function open(socket: TestSocket, message?: string): Promise<GroomSnapshot> {
  const { status, body } = await t.call("POST", "/api/groom", { project: "demo", message });
  expect(status).toBe(200);
  socket.send({ type: "subscribe", topic: `groom:${body.id}` });
  await socket.waitFor((m) => m.type === "groom-snapshot");
  return body;
}

const snapshot = async (id: string): Promise<GroomSnapshot> => (await t.call("GET", `/api/groom/${id}`)).body;
const entryUpdate = (matches: (e: GroomEntry) => boolean) => (m: ServerMessage) =>
  m.type === "groom" && m.update.op === "entry" && matches(m.update.entry);
async function reach(id: string, state: GroomSnapshot["state"]): Promise<GroomSnapshot> {
  for (let i = 0; i < 200; i++) {
    const session = await snapshot(id);
    if (session.state === state) return session;
    await Bun.sleep(5);
  }
  throw new Error(`the session did not become ${state}`);
}
const idle = (id: string) => reach(id, "idle");

test("a full session: streaming, a question, a rejected and a corrected plan, an edit, approval", async () => {
  const calls: InvokeArgs[] = [];
  let toolReplies: string[] = [];
  t.deps.invokeRole = invokeStub(async (...args) => {
    calls.push(args);
    const [ctx, , , opts] = args;
    const emit = (event: Parameters<NonNullable<typeof ctx.onAgentEvent>>[1]) => ctx.onAgentEvent?.("planner", event);
    if (calls.length > 1) return { text: "Understood.", sessionId: "s1" };
    emit({ type: "tool", name: "Read", summary: "src/a.ts" });
    emit({ type: "tool", name: "Grep", summary: "foo" });
    emit({ type: "text-delta", text: "Look" });
    emit({ type: "text-delta", text: "ing" });
    emit({ type: "text", text: "Looking." });
    const answers = await opts.onQuestion?.([{ id: "q1", question: "Which?", options: [{ label: "A" }] }]);
    expect(answers).toEqual({ q1: "A" });
    toolReplies = [
      await propose(args, plan(story("a", { dependsOn: ["ghost"] }))),
      await propose(args, plan(story("a"), story("b", { dependsOn: ["a"] }))),
    ];
    return { text: "Done.", sessionId: "s1" };
  });

  const socket = await t.socket();
  const { id } = await open(socket);
  socket.send({ type: "groom-message", sessionId: id, text: "Build a thing" });

  await socket.waitFor((m) => m.type === "groom" && m.update.op === "delta" && m.update.text === "ing");
  const asked = await socket.waitFor(entryUpdate((e) => e.kind === "question"));
  const question = asked.type === "groom" && asked.update.op === "entry" ? asked.update.entry : undefined;
  expect((await snapshot(id)).state).toBe("waiting");
  socket.send({ type: "groom-answer", sessionId: id, entryId: question!.id, answers: { q1: "A" } });

  const proposed = await idle(id);
  expect(proposed.entries.map((e) => e.kind)).toEqual(["user", "activity", "assistant", "question", "proposal"]);
  expect(proposed.entries[1]).toMatchObject({ steps: [{ name: "Read" }, { name: "Grep" }] });
  expect(proposed.entries[2]).toMatchObject({ text: "Looking." });
  expect(proposed.entries[3]).toMatchObject({ state: "answered", answers: { q1: "A" } });
  expect(toolReplies[0]).toContain("items[0].dependsOn[0]");
  expect(toolReplies[1]).toContain("reviewing");
  expect(proposed.proposal).toMatchObject({ revision: 1, by: "agent", applied: false, plan: { project: "demo" } });
  expect(proposed.title).toBe("Build a thing");

  // What the planner was given.
  const [ctx, role, vars, opts] = calls[0]!;
  expect([role, ctx.cwd, opts.access, opts.userPrompt, opts.resumeSession]).toEqual([
    "planner", t.root, "read-only", "Build a thing", undefined,
  ]);
  expect(vars).toMatchObject({ project: "demo", context: "(none)", checks: "- test: `bun test`", plan_detail: "auto" });
  expect(JSON.parse(vars.plan_schema!)).toHaveProperty("properties.items");

  // Dry run of an edit, then send the edit back.
  const edited = structuredClone(proposed.proposal!.plan);
  edited.items[0]!.title = "";
  const invalid = await t.call("POST", `/api/groom/${id}/validate`, { plan: edited });
  expect(invalid.body.errors[0].path).toBe("items[0].title");
  edited.items[0]!.title = "Better title";
  socket.send({ type: "groom-revise", sessionId: id, plan: edited, note: "Smaller please" });
  await socket.waitFor(entryUpdate((e) => e.kind === "user" && e.editedPlan === true));
  const revised = await idle(id);
  expect(calls[1]![3].resumeSession).toBe("s1");
  expect(calls[1]![3].userPrompt).toContain("Better title");
  expect(calls[1]![3].userPrompt).toContain("Smaller please");
  expect(revised.proposal).toMatchObject({ by: "user", plan: edited });

  // Approve and mark ready.
  const approved = await t.call("POST", `/api/groom/${id}/approve`, { plan: edited, ready: true });
  expect(approved.body).toMatchObject({ ok: true, created: [{ ref: "a" }, { ref: "b" }] });
  const items = await t.app.store.listItems({ project: "demo" });
  expect(items.map((i) => [i.title, i.status])).toEqual([["Better title", "ready"], ["Story b", "ready"]]);
  expect(items[1]!.dependsOn).toEqual([items[0]!.id]);
  expect((await t.call("POST", `/api/groom/${id}/approve`, { ready: true })).status).toBe(409);

  // The next message carries what happened.
  socket.send({ type: "groom-message", sessionId: id, text: "Anything else?" });
  await socket.waitFor(entryUpdate((e) => e.kind === "user" && e.text === "Anything else?"));
  await idle(id);
  expect(calls[2]![3].userPrompt).toContain(items[0]!.id);
  expect(calls[2]![3].userPrompt).toEndWith("Anything else?");

  // A page opened later sees the same session.
  const late = await t.socket();
  late.send({ type: "subscribe", topic: `groom:${id}` });
  const replay = await late.waitFor((m) => m.type === "groom-snapshot");
  expect(replay).toEqual({ type: "groom-snapshot", session: await snapshot(id) });
  expect((await t.call("GET", "/api/groom")).body).toMatchObject([{ id, title: "Build a thing", state: "idle" }]);

  await t.call("POST", `/api/groom/${id}/close`);
  expect((await t.app.runlog.get(id))?.record).toMatchObject({ kind: "groom", outcome: "done" });
});

test("interrupting a turn declines the open question and leaves the session usable", async () => {
  let answers: unknown = "unset";
  let turns = 0;
  t.deps.invokeRole = invokeStub(async (ctx, _role, _vars, opts) => {
    if (++turns > 1) return { text: "Back." };
    answers = await opts.onQuestion?.([{ id: "q1", question: "?" }]);
    ctx.onAgentEvent?.("planner", { type: "text", text: "too late" });
    return { ok: false, error: { kind: "aborted", message: "aborted" } };
  });
  const socket = await t.socket();
  const { id } = await open(socket, "Go");
  await reach(id, "waiting");
  socket.send({ type: "groom-message", sessionId: id, text: "More" });
  await socket.waitFor((m) => m.type === "error" && m.code === "conflict");
  socket.send({ type: "groom-interrupt", sessionId: id });
  const stopped = await idle(id);
  expect(answers).toBeNull();
  expect(stopped.entries.map((e) => e.kind)).toEqual(["user", "question", "error"]);
  socket.send({ type: "groom-message", sessionId: id, text: "Again" });
  await socket.waitFor(entryUpdate((e) => e.kind === "assistant" && e.text === "Back."));
});

test("a failed turn is shown, and approving as drafts keeps drafts", async () => {
  t.deps.invokeRole = invokeStub(async (...args) => {
    await propose(args, plan(story("a")));
    return { ok: false, error: { kind: "usage-limit", message: "limit reached" } };
  });
  const socket = await t.socket();
  const { id } = await open(socket, "Go");
  expect((await idle(id)).entries.at(-1)).toMatchObject({ kind: "error", text: "limit reached" });
  const result = await t.call("POST", `/api/groom/${id}/approve`, {});
  expect(result.body.ready).toEqual([]);
  expect((await t.app.store.listItems()).map((i) => i.status)).toEqual(["draft"]);
});

test("needs a project with a checkout", async () => {
  await t.app.store.createProject({ name: "bare", repo: "x/y", defaultBranch: "main", checks: [] });
  expect((await t.call("POST", "/api/groom", { project: "bare" })).status).toBe(409);
  expect((await t.call("POST", "/api/groom", { project: "none" })).status).toBe(404);
  expect((await t.call("GET", "/api/groom/none")).status).toBe(404);
});
