import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentRequest, HostTool, RoleName } from "../core/types.ts";
import { createBackends, FakeBackend } from "./index.ts";

function request(role: RoleName = "worker", over: Partial<AgentRequest> = {}): AgentRequest {
  return {
    role,
    profile: { backend: "fake", model: "m1", effort: "low", prompt: role, timeoutMinutes: 1 },
    prompt: "go",
    cwd: tmpdir(),
    access: "write",
    ...over,
  };
}

const echo: HostTool = {
  name: "echo",
  description: "",
  inputSchema: { type: "object" },
  execute: async (args) => `got ${JSON.stringify(args)}`,
};

test("merges a partial result over defaults", async () => {
  const fake = new FakeBackend({ worker: { text: "hi", usage: { inputTokens: 5, outputTokens: 1 } } });
  const result = await fake.run(request());
  expect(result).toMatchObject({
    ok: true,
    text: "hi",
    model: "m1",
    sessionId: "fake-worker-0",
    usage: { inputTokens: 5, outputTokens: 1 },
  });
  expect(result.durationMs).toBeGreaterThanOrEqual(0);
});

test("an error makes ok false", async () => {
  const fake = new FakeBackend({ worker: { error: { kind: "usage-limit", message: "x" } } });
  expect(await fake.run(request())).toMatchObject({ ok: false, error: { kind: "usage-limit" } });
});

test("array steps answer one call each, per role, then throw", async () => {
  const fake = new FakeBackend({ worker: [{ text: "a" }, { text: "b" }], validator: [{ text: "v" }] });
  expect((await fake.run(request())).text).toBe("a");
  expect((await fake.run(request("validator"))).text).toBe("v");
  expect((await fake.run(request())).text).toBe("b");
  await expect(fake.run(request())).rejects.toThrow('role "worker" was called 3 times but the script has 2 step(s)');
  await expect(fake.run(request("planner"))).rejects.toThrow('no steps for role "planner"');
});

test("a single step answers every call and sees the call index", async () => {
  const fake = new FakeBackend({ worker: (_, index) => ({ text: `n${index}` }) });
  const results = await Promise.all([fake.run(request()), fake.run(request())]);
  expect(results.map((r) => r.text)).toEqual(["n0", "n1"]);
});

test("records requests", async () => {
  const fake = new FakeBackend({ worker: {}, planner: {} });
  await fake.run(request("worker", { prompt: "one" }));
  await fake.run(request("planner", { prompt: "two" }));
  expect(fake.calls.map((c) => c.prompt)).toEqual(["one", "two"]);
  expect(fake.callsFor("planner")).toHaveLength(1);
});

test("a step can write files and commit in cwd", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fake-"));
  try {
    await Bun.$`git init -q`.cwd(cwd);
    const fake = new FakeBackend({
      worker: async (r) => {
        await Bun.write(join(r.cwd, "a.txt"), "x");
        await Bun.$`git add -A && git -c user.name=t -c user.email=t@t commit -qm "Add a"`.cwd(r.cwd);
        return { text: "committed" };
      },
    });
    await fake.run(request("worker", { cwd }));
    expect(await Bun.$`git log --format=%s`.cwd(cwd).text()).toBe("Add a\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("emits events and raw messages", async () => {
  const events: AgentEvent[] = [];
  const raw: unknown[] = [];
  const fake = new FakeBackend({ worker: { text: "bye" } });
  await fake.run(request("worker", { onEvent: (e) => events.push(e), onRaw: (m) => raw.push(m) }));
  expect(events).toEqual([
    { type: "status", message: "fake worker call 0" },
    { type: "text", text: "bye" },
  ]);
  expect(raw).toHaveLength(2);
});

test("callTool runs a host tool and names the ones on offer when it is missing", async () => {
  const fake = new FakeBackend({
    planner: [
      async (r) => ({ text: await FakeBackend.callTool(r, "echo", { a: 1 }) }),
      async (r) => ({ text: await FakeBackend.callTool(r, "nope") }),
    ],
  });
  expect((await fake.run(request("planner", { tools: [echo] }))).text).toBe('got {"a":1}');
  await expect(fake.run(request("planner", { tools: [echo] }))).rejects.toThrow('no tool "nope" (offered: echo)');
});

test("ask returns the host's answers, or null when nobody answers", async () => {
  const fake = new FakeBackend({
    planner: async (r) => ({ text: String((await FakeBackend.ask(r, [{ id: "q", question: "?" }]))?.q) }),
  });
  expect((await fake.run(request("planner", { onQuestion: async (qs) => ({ [qs[0]!.id]: "yes" }) }))).text).toBe("yes");
  expect((await fake.run(request("planner"))).text).toBe("undefined");
});

test("honours signal before and during a call, and the timeout", async () => {
  let ran = 0;
  const fake = new FakeBackend({
    worker: () => {
      ran++;
      return new Promise(() => {});
    },
  });
  expect((await fake.run(request("worker", { signal: AbortSignal.abort() }))).error?.kind).toBe("aborted");
  expect(ran).toBe(0);
  const controller = new AbortController();
  const running = fake.run(request("worker", { signal: controller.signal }));
  controller.abort();
  expect((await running).error?.kind).toBe("aborted");
  const profile = { ...request().profile, timeoutMinutes: 0.0002 };
  expect((await fake.run(request("worker", { profile }))).error?.kind).toBe("timeout");
});

test("a schema without scripted output is invalid-output", async () => {
  const fake = new FakeBackend({ validator: [{}, { output: { a: 1 } }] });
  const outputSchema = { type: "object" };
  expect((await fake.run(request("validator", { outputSchema }))).error?.kind).toBe("invalid-output");
  expect(await fake.run(request("validator", { outputSchema }))).toMatchObject({ ok: true, output: { a: 1 } });
});

test("resuming keeps the session id", async () => {
  const fake = new FakeBackend({ worker: {} });
  expect((await fake.run(request("worker", { resumeSession: "s1" }))).sessionId).toBe("s1");
});

test("createBackends returns every backend, with an empty fake", async () => {
  const backends = createBackends();
  expect(Object.entries(backends).map(([key, b]) => [key, b.name])).toEqual([
    ["claude", "claude"],
    ["fake", "fake"],
  ]);
  await expect(backends.fake.run(request())).rejects.toThrow("no steps");
});
