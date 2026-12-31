/** Test helpers: a scratch origin and checkout, a real store and run log, scripted agents, and a stub `gh`. */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, setDefaultTimeout } from "bun:test";
import { FakeBackend, type FakeScript } from "../agents/fake.ts";
import { createApp } from "../app.ts";
import type {
  AgentRequest,
  App,
  Check,
  Config,
  DeepPartial,
  Item,
  NewItem,
  RunEvent,
} from "../core/types.ts";
import { initStore } from "../store/index.ts";
import { createDriver } from "./index.ts";
import { sh } from "./testing-agents.ts";

export * from "./testing-agents.ts";

export const PROJECT = "demo";

// Every test runs many git processes.
setDefaultTimeout(60_000);

// ── world ──

const GH = `#!/bin/sh
if [ -f "$GH_STUB_DIR/fail" ]; then echo "gh: not signed in" >&2; exit 1; fi
state="$GH_STUB_DIR/open-$(printf %s "$3" | tr / _)"
if [ "$2" = "view" ]; then cat "$state" 2>/dev/null; exit; fi
n=$(ls "$GH_STUB_DIR" | grep -c '^call-')
printf '%s\\0' "$@" > "$GH_STUB_DIR/call-$n"
for arg in "$@"; do [ "$last" = "--head" ] && head=$arg; last=$arg; done
echo "https://github.com/acme/demo/pull/$n" | tee "$GH_STUB_DIR/open-$(printf %s "$head" | tr / _)"
`;

export interface World {
  dir: string;
  root: string;
  checkout: string;
  origin: string;
  app: App;
  /** Replace the agents' script. Returns the backend, for inspecting its calls. */
  script(steps: FakeScript): FakeBackend;
  item(input: Partial<NewItem> & { title: string }): Promise<Item>;
  checks(checks: Check[]): Promise<void>;
  configure(overrides: DeepPartial<Config>): Promise<void>;
  worktree(id: string): string;
  hasWorktree(id: string): Promise<boolean>;
  /** Pull requests opened so far, as flag → value. */
  prs(): Promise<Record<string, string>[]>;
  breakGh(): Promise<void>;
  fixGh(): Promise<void>;
  events(runId: string): Promise<RunEvent[]>;
  /** Files on a branch of origin. */
  files(branch: string): Promise<string[]>;
}

/**
 * A fresh world per test. After every test it asserts that the checkout was left
 * alone and that no item id reached origin, a pull request, or an agent's prompt.
 */
export function useWorld(): () => World {
  let world: World;
  let prompts: string[] = [];
  const saved = { ...process.env };

  beforeEach(async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "driver-")));
    const [root, checkout, origin, bin, gh] = ["store", "checkout", "origin.git", "bin", "gh"].map((name) =>
      join(dir, name),
    ) as [string, string, string, string, string];
    await Promise.all([mkdir(bin), mkdir(gh)]);
    await Bun.write(join(bin, "gh"), GH);
    await chmod(join(bin, "gh"), 0o755);
    if (await Bun.file("/usr/bin/git").exists()) await symlink("/usr/bin/git", join(bin, "git"));
    await Bun.write(
      join(dir, "gitconfig"),
      "[user]\nname = Ada\nemail = ada@example.com\n[init]\ndefaultBranch = main\n[commit]\ngpgsign = false\n",
    );
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.GH_STUB_DIR = gh;
    process.env.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";

    await sh(dir, `git init -q --bare origin.git && git clone -q origin.git checkout 2>/dev/null`);
    await Bun.write(join(checkout, "README.md"), "demo\n");
    await Bun.write(join(checkout, "shared.txt"), "start\n");
    await Bun.write(join(checkout, ".gitignore"), "ignored/\n");
    await sh(checkout, "git checkout -qB main && git add -A && git commit -qm Initial && git push -q origin main");
    // The user is in the middle of something else.
    await sh(checkout, "git checkout -qb elsewhere");

    await initStore(root);
    let backend = new FakeBackend({});
    prompts = [];
    const relay = {
      name: "fake" as const,
      run: (request: AgentRequest) => {
        prompts.push(request.prompt);
        return backend.run(request);
      },
      check: () => backend.check(),
    };
    const app = await createApp({ root, backends: { claude: relay, fake: relay }, createDriver });
    await app.store.createProject({
      name: PROJECT,
      repo: "git@github.com:acme/demo.git",
      defaultBranch: "main",
      checks: [],
    });
    await app.store.setCheckout(PROJECT, checkout);

    world = {
      dir,
      root,
      checkout,
      origin,
      app,
      script(steps) {
        backend = new FakeBackend(steps);
        return backend;
      },
      async item(input) {
        // Items are ordered by creation time; within one millisecond the order would be random.
        await Bun.sleep(2);
        return app.store.createItem({ project: PROJECT, type: "story", status: "ready", ...input });
      },
      checks: async (checks) => void (await app.store.updateProject(PROJECT, { checks })),
      configure: async (overrides) => void (await app.store.updateProject(PROJECT, { overrides })),
      worktree: (id) => join(app.store.worktreesDir(PROJECT), id),
      hasWorktree: (id) => Bun.file(join(app.store.worktreesDir(PROJECT), id, ".git")).exists(),
      async prs() {
        const names = (await sh(gh, "ls")).split("\n").filter((name) => name.startsWith("call-"));
        return Promise.all(
          names.map(async (name) => {
            const args = (await readFile(join(gh, name), "utf8")).split("\0").slice(0, -1);
            const flags: Record<string, string> = {};
            for (let i = 2; i < args.length; i++) {
              const next = args[i + 1];
              if (args[i] === "--draft" || next === undefined) flags[args[i]!] = "true";
              else flags[args[i]!] = args[++i]!;
            }
            return flags;
          }),
        );
      },
      fixGh: () => rm(join(gh, "fail")),
      breakGh: async () => void (await Bun.write(join(gh, "fail"), "")),
      events: async (runId) => (await app.runlog.get(runId))!.events,
      files: async (branch) => (await sh(origin, `git ls-tree -r --name-only '${branch}'`)).split("\n").sort(),
    };
  });

  afterEach(async () => {
    try {
      const { checkout, origin, app } = world;
      expect(await sh(checkout, "git status --porcelain --ignored")).toBe("");
      expect(await sh(checkout, "git symbolic-ref --short HEAD")).toBe("elsewhere");
      const ids = (await app.store.listItems()).map((item) => item.id);
      const exposed = [
        await sh(origin, "git for-each-ref --format='%(refname)'"),
        await sh(origin, "git log --all --format=%B"),
        JSON.stringify(await world.prs()),
        ...prompts,
      ].join("\n");
      for (const id of ids) expect(exposed).not.toContain(id);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  return () => world;
}
