/** `init`, `project …` and `context`. */
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import type { Command } from "commander";
import { LoomError, type Project } from "../core/types.ts";
import { initStore, normalizeRemote, resolveLoomDir } from "../store/index.ts";
import type { Context } from "./context.ts";
import { table } from "./format.ts";
import { gitOutput } from "./git.ts";

/** A repo basename reduced to the store's project-name rule. */
export function projectNameFrom(repo: string): string {
  return basename(normalizeRemote(repo))
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 64)
    .replace(/[-.]+$/, "");
}

async function addProject(
  ctx: Context,
  command: Command,
  name: string | undefined,
  opts: { repo?: string; defaultBranch?: string },
): Promise<void> {
  const app = await ctx.app(command);
  const git = (...args: string[]) => gitOutput(args, ctx.cwd, ctx.env);

  const checkout = git("rev-parse", "--show-toplevel");
  if (!checkout) throw new LoomError("git", "run `loom project add` inside the project's git repository");
  const repo = opts.repo ?? git("remote", "get-url", "origin");
  if (!repo) throw new LoomError("git", 'this repository has no "origin" remote; pass --repo <url>');

  const owner = await app.store.projectForRemote(repo);
  const projectName = name ?? owner?.name ?? projectNameFrom(repo);
  if (!projectName) throw new LoomError("invalid", `cannot derive a project name from ${repo}; pass one`);
  if (owner && owner.name !== projectName) {
    throw new LoomError("duplicate", `${repo} already belongs to project "${owner.name}"`);
  }

  const existing = await app.store.getProject(projectName);
  if (existing) {
    if (normalizeRemote(existing.repo) !== normalizeRemote(repo)) {
      throw new LoomError(
        "duplicate",
        `project "${projectName}" already exists for ${existing.repo}; choose another name`,
      );
    }
    await app.store.setCheckout(projectName, checkout);
    ctx.print(`project ${projectName} already exists; recorded checkout ${checkout}`);
    return;
  }

  const defaultBranch =
    opts.defaultBranch ??
    git("symbolic-ref", "refs/remotes/origin/HEAD")?.replace(/^refs\/remotes\/origin\//, "") ??
    git("symbolic-ref", "--short", "HEAD");
  if (!defaultBranch) throw new LoomError("git", "cannot tell the default branch; pass --default-branch");

  const project = await app.store.createProject({ name: projectName, repo, defaultBranch, checks: [] });
  await app.store.setCheckout(project.name, checkout);
  ctx.print(`added project ${project.name} (${project.repo}, default branch ${project.defaultBranch})`);
  ctx.print(`checkout: ${checkout}`);
}

function describeProject(ctx: Context, project: Project, checkout: string | undefined): void {
  ctx.print(project.name);
  ctx.print(`  repo:           ${project.repo}`);
  ctx.print(`  default branch: ${project.defaultBranch}`);
  ctx.print(`  checkout:       ${checkout ?? "(none on this machine)"}`);
  ctx.print(`  checks:${project.checks.length ? "" : "         (none)"}`);
  const rows = project.checks.map((check) => [check.name, check.command]);
  for (const line of table(rows)) ctx.print(`    ${line}`);
  if (project.overrides) ctx.print(`  overrides:      ${JSON.stringify(project.overrides)}`);
}

export function registerProjectCommands(program: Command, ctx: Context): void {
  program
    .command("init")
    .description("create or initialise the loom store")
    .action(async (_opts, command: Command) => {
      const root = ctx.root(command) ?? resolveLoomDir();
      await initStore(root);
      ctx.print(`loom store ready at ${root}`);
      ctx.print(`To sync it, add a private remote: git -C ${root} remote add origin <url>`);
    });

  const project = program.command("project").description("manage projects");

  project
    .command("add [name]")
    .description("register the repository you are in, and record its checkout")
    .option("--repo <url>", "repository URL (default: the origin remote)")
    .option("--default-branch <branch>", "default branch")
    .action((name, opts, command: Command) => addProject(ctx, command, name, opts));

  project
    .command("list")
    .description("list projects")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const projects = await (await ctx.app(command)).store.listProjects();
      if (command.optsWithGlobals().json) return ctx.json(projects);
      if (!projects.length) return ctx.print("no projects");
      for (const line of table(projects.map((p) => [p.name, p.defaultBranch, p.repo]))) ctx.print(line);
    });

  project
    .command("show <name>")
    .description("show one project")
    .option("--json", "JSON output")
    .action(async (name: string, _opts, command: Command) => {
      const app = await ctx.app(command);
      const found = await ctx.requireProject(app, name);
      if (command.optsWithGlobals().json) return ctx.json(found);
      describeProject(ctx, found, await app.store.getCheckout(name));
    });

  const check = project.command("check").description("edit the checks run on every story");

  check
    .command("add <name> <command>")
    .description("add a check")
    .option("--project <name>", "project (default: from cwd)")
    .action(async (name: string, shell: string, _opts, command: Command) => {
      const app = await ctx.app(command);
      const current = await ctx.currentProject(app, command.optsWithGlobals().project);
      if (current.checks.some((c) => c.name === name)) {
        throw new LoomError("duplicate", `project "${current.name}" already has a check "${name}"`);
      }
      await app.store.updateProject(current.name, { checks: [...current.checks, { name, command: shell }] });
      ctx.print(`added check ${name} to ${current.name}`);
    });

  check
    .command("rm <name>")
    .description("remove a check")
    .option("--project <name>", "project (default: from cwd)")
    .action(async (name: string, _opts, command: Command) => {
      const app = await ctx.app(command);
      const current = await ctx.currentProject(app, command.optsWithGlobals().project);
      const checks = current.checks.filter((c) => c.name !== name);
      if (checks.length === current.checks.length) {
        throw new LoomError("not-found", `project "${current.name}" has no check "${name}"`);
      }
      await app.store.updateProject(current.name, { checks });
      ctx.print(`removed check ${name} from ${current.name}`);
    });

  program
    .command("context")
    .description("print or edit the project's standing notes (context.md)")
    .option("--edit", "open in $EDITOR")
    .option("--project <name>", "project (default: from cwd)")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      const { name } = await ctx.currentProject(app, opts.project);
      if (opts.edit) {
        const path = join(app.store.projectDir(name), "context.md");
        if (!existsSync(path)) await app.store.writeContext(name, "");
        return ctx.edit(path);
      }
      const context = await app.store.readContext(name);
      if (opts.json) return ctx.json({ project: name, context });
      if (context) ctx.io.stdout(context.endsWith("\n") ? context : `${context}\n`);
    });
}
