import { describe, expect, test } from "bun:test";
import type { AuditModule } from "./context.ts";
import { addProject, useCli } from "./testing.ts";

const cli = useCli();
const seen: unknown[] = [];

const audit: AuditModule = {
  async collectOutcomes(_app, project) {
    seen.push(["outcomes", project]);
    return [{ runId: "r1", added: 2, markedDone: "abc234" }];
  },
  async runAudit(_app, project, opts) {
    seen.push(["audit", project, opts?.focus]);
    return {
      runId: "r2",
      path: "/tmp/audit.md",
      report: {
        summary: "All fine.",
        findings: [{ title: "Slow", severity: "low", evidence: "", cause: "", recommendation: "Speed up" }],
        comparisons: [],
      },
    };
  },
  async runEval(_app, runId, overrides) {
    seen.push(["eval", runId, overrides]);
    return { runId } as never;
  },
  formatEvalComparison: () => "comparison table\n",
  async doctor() {
    return [
      { name: "git", ok: true, detail: "2.0" },
      { name: "gh", ok: false, detail: "missing", fix: "brew install gh" },
    ];
  },
};

describe("audit commands", () => {
  test("outcomes, audit and eval pass their arguments through", async () => {
    seen.length = 0;
    await addProject(cli.app);
    expect(await cli.ok(["outcomes"], { audit })).toBe("added 2 outcomes\n  r1  +2\ndone: abc234\n");
    const out = await cli.ok(["audit", "--project", "demo", "--focus", "speed"], { audit });
    expect(out).toContain("[low] Slow");
    expect(out).toContain("/tmp/audit.md");
    expect(await cli.ok(["eval", "r9", "--set", "run.bestOf=5"], { audit })).toBe("comparison table\n");
    expect(JSON.parse(await cli.ok(["eval", "r9", "--json"], { audit }))).toEqual({ runId: "r9" });
    expect(seen.slice(0, 3)).toEqual([
      ["outcomes", undefined],
      ["audit", "demo", "speed"],
      ["eval", "r9", { run: { bestOf: 5 } }],
    ]);
  });

  test("doctor marks failures and exits 1", async () => {
    const result = await cli.run(["doctor"], { audit });
    expect(result.code).toBe(1);
    expect(result.out).toContain("✓ git");
    expect(result.out).toContain("✗ gh");
    expect(result.out).toContain("fix: brew install gh");
    expect(JSON.parse((await cli.run(["doctor", "--json"], { audit })).out)).toHaveLength(2);
  });
});

describe("serve", () => {
  test("prints the URL and stops when asked", async () => {
    let port = 0;
    let stopped = false;
    const out = await cli.ok(["serve", "--port", "5000"], {
      server: {
        async startServer(_app, opts) {
          port = opts.port;
          return { url: "http://localhost:5000", stop: async () => void (stopped = true) };
        },
      },
      waitForShutdown: async () => {},
    });
    expect({ out, port, stopped }).toEqual({ out: "http://localhost:5000\n", port: 5000, stopped: true });
  });
});
