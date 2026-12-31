import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectNameFrom } from "./project.ts";
import { addProject, git, gitEnv, useCli } from "./testing.ts";

const cli = useCli();

describe("init", () => {
  test("creates the store and is idempotent", async () => {
    const root = join(cli.dir, "fresh");
    const first = await cli.ok(["init", "--root", root], { app: undefined });
    expect(first).toContain(root);
    expect(first).toContain("remote add origin");
    const ignore = readFileSync(join(root, ".gitignore"), "utf8");
    await cli.ok(["--root", root, "init"], { app: undefined });
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(ignore);
    expect(existsSync(join(root, ".git"))).toBe(true);
  });

  test("a missing store is a config error", async () => {
    const result = await cli.run(["--root", join(cli.dir, "nope"), "list"], { app: undefined });
    expect(result.code).toBe(8);
    expect(result.err).toContain("loom init");
  });
});

describe("project add", () => {
  test("registers the repo and writes nothing into it", async () => {
    const repo = cli.repo("work", "git@github.com:acme/My.Web_App.git");
    await cli.ok(["project", "add"], { cwd: repo });
    const project = await cli.app.store.getProject("my.web_app");
    expect(project).toMatchObject({ repo: "github.com/acme/My.Web_App", defaultBranch: "main" });
    expect(await cli.app.store.getCheckout("my.web_app")).toBe(repo);
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
  });

  test("takes the default branch from origin/HEAD, then flags", async () => {
    const repo = cli.repo("work", "https://github.com/acme/api");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    await cli.ok(["project", "add"], { cwd: repo });
    expect((await cli.app.store.getProject("api"))?.defaultBranch).toBe("trunk");

    const other = cli.repo("other");
    await cli.ok(["project", "add", "tool", "--repo", "https://github.com/acme/tool", "--default-branch", "dev"], {
      cwd: other,
    });
    expect((await cli.app.store.getProject("tool"))?.defaultBranch).toBe("dev");
  });

  test("an existing project only records the checkout", async () => {
    await addProject(cli.app);
    const repo = cli.repo("clone", "https://github.com/acme/demo");
    const out = await cli.ok(["project", "add"], { cwd: repo });
    expect(out).toContain("already exists");
    expect(await cli.app.store.getCheckout("demo")).toBe(repo);
    expect(await cli.app.store.listProjects()).toHaveLength(1);
  });

  test("refuses a name or remote that belongs to another project", async () => {
    await addProject(cli.app);
    const clash = cli.repo("clash", "https://github.com/other/demo");
    expect((await cli.run(["project", "add"], { cwd: clash })).code).toBe(3);
    const same = cli.repo("same", "https://github.com/acme/demo");
    expect((await cli.run(["project", "add", "second"], { cwd: same })).code).toBe(3);
  });

  test("needs a git repo with a remote", async () => {
    expect((await cli.run(["project", "add"])).code).toBe(7);
    expect((await cli.run(["project", "add"], { cwd: cli.repo("bare") })).code).toBe(7);
  });

  test("names are sanitised", () => {
    expect(projectNameFrom("git@github.com:a/123 My App!.git")).toBe("my-app");
  });
});

describe("current project", () => {
  test("comes from the origin remote, or --project", async () => {
    await addProject(cli.app);
    const repo = cli.repo("work", "ssh://git@github.com/acme/demo.git");
    await cli.ok(["project", "check", "add", "test", "bun test"], { cwd: repo });
    await cli.ok(["project", "check", "add", "lint", "bun lint", "--project", "demo"]);
    expect((await cli.app.store.getProject("demo"))?.checks).toEqual([
      { name: "test", command: "bun test" },
      { name: "lint", command: "bun lint" },
    ]);
    expect((await cli.run(["project", "check", "add", "test", "x"], { cwd: repo })).code).toBe(3);
    await cli.ok(["project", "check", "rm", "test"], { cwd: repo });
    expect((await cli.run(["project", "check", "rm", "test"], { cwd: repo })).code).toBe(2);
    expect((await cli.app.store.getProject("demo"))?.checks.map((c) => c.name)).toEqual(["lint"]);
  });

  test("fails with a hint when the repo is unknown", async () => {
    for (const cwd of [cli.dir, cli.repo("unknown", "https://github.com/acme/zzz")]) {
      const result = await cli.run(["context"], { cwd });
      expect(result.code).toBe(2);
      expect(result.err).toContain("loom project add");
    }
  });
});

describe("project list, show and context", () => {
  test("human and JSON forms", async () => {
    await addProject(cli.app);
    expect(await cli.ok(["project", "list"])).toContain("github.com/acme/demo");
    expect(JSON.parse(await cli.ok(["project", "list", "--json"]))).toEqual([
      { name: "demo", repo: "github.com/acme/demo", defaultBranch: "main", checks: [] },
    ]);
    expect(await cli.ok(["project", "show", "demo"])).toContain("(none on this machine)");
    expect(JSON.parse(await cli.ok(["project", "show", "demo", "--json"])).name).toBe("demo");
    expect((await cli.run(["project", "show", "nope"])).code).toBe(2);
  });

  test("context prints and edits context.md", async () => {
    await addProject(cli.app);
    const script = join(cli.dir, "editor.sh");
    writeFileSync(script, 'echo "use tabs" > "$1"\n');
    await cli.ok(["context", "--edit", "--project", "demo"], { env: { ...gitEnv, EDITOR: `sh ${script}` } });
    expect(await cli.ok(["context", "--project", "demo"])).toBe("use tabs\n");
    expect(JSON.parse(await cli.ok(["context", "--project", "demo", "--json"]))).toEqual({
      project: "demo",
      context: "use tabs\n",
    });
  });
});

describe("the loom executable", () => {
  test("runs as a program and exits with the error's code", () => {
    const main = join(import.meta.dir, "main.ts");
    const root = join(cli.dir, "spawned");
    const loom = (...args: string[]) => Bun.spawnSync([process.execPath, main, ...args, "--root", root], { env: gitEnv });
    expect(loom("init").exitCode).toBe(0);
    expect(loom("init").stdout.toString()).toContain(root);
    expect(loom("--help").stdout.toString()).toContain("groom");
    const missing = Bun.spawnSync([process.execPath, main, "list", "--root", join(cli.dir, "nope")], { env: gitEnv });
    expect(missing.exitCode).toBe(8);
    expect(missing.stderr.toString()).toStartWith("error: no loom store");
  });
});
