/** Planning and item commands: `apply`, the listings, and the status actions. */
import { join, resolve } from "node:path";
import { Option, type Command } from "commander";
import { normalizePlan } from "../core/plan.ts";
import { EXIT_CODES, LoomError, STATUSES, type App, type Item, type ItemType, type Status } from "../core/types.ts";
import type { Context } from "./context.ts";
import { inReview, itemRow, marker, statusLabel, table } from "./format.ts";

type TreeNode = Item & { children?: Item[] };

async function readPlan(ctx: Context, file: string): Promise<unknown> {
  let source: string;
  if (file === "-") {
    source = await (ctx.io.readStdin?.() ?? Bun.stdin.text());
  } else {
    const handle = Bun.file(resolve(ctx.cwd, file));
    if (!(await handle.exists())) throw new LoomError("not-found", `no such file: ${file}`);
    source = await handle.text();
  }
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new LoomError("invalid", `the plan is not valid JSON: ${(error as Error).message}`);
  }
}

async function apply(ctx: Context, command: Command, file: string): Promise<void> {
  const opts = command.optsWithGlobals();
  const app = await ctx.app(command);
  const plan = normalizePlan(await readPlan(ctx, file));
  if (typeof plan === "object" && plan !== null && !Array.isArray(plan) && !plan.project) {
    plan.project = (await ctx.currentProject(app)).name;
  }

  const result = await app.store.apply(plan, { dryRun: Boolean(opts.dryRun) });
  if (!result.ok) {
    for (const error of result.errors) ctx.warn(`${error.path || "plan"}: ${error.message}`);
    if (opts.json) ctx.json({ errors: result.errors });
    ctx.exitCode = EXIT_CODES.invalid;
    return;
  }
  if (opts.json) return ctx.json({ created: result.created });
  if (opts.dryRun) return ctx.print("the plan is valid; nothing was written");
  const rows = await Promise.all(
    result.created.map(async ({ ref, id }) => {
      const item = await app.store.requireItem(id);
      return [id, item.type, item.title, `(${ref})`];
    }),
  );
  for (const line of table(rows)) ctx.print(`created ${line}`);
}

function printItems(ctx: Context, items: Item[], empty: string): void {
  if (!items.length) return ctx.print(empty);
  const several = new Set(items.map((item) => item.project)).size > 1;
  const rows = items.map((item) => (several ? [item.project, ...itemRow(item)] : itemRow(item)));
  for (const line of table(rows)) ctx.print(line);
}

function show(ctx: Context, item: Item): void {
  ctx.print(`${item.id}  ${item.type}  ${item.status}  ${item.title}`);
  ctx.print(`project: ${item.project}`);
  if (item.parent) ctx.print(`epic:    ${item.parent}`);
  if (item.dependsOn.length) ctx.print(`needs:   ${item.dependsOn.join(", ")}`);
  if (item.branch) ctx.print(`branch:  ${item.branch}`);
  if (item.prUrl) ctx.print(`PR:      ${item.prUrl}`);
  if (item.needsYou) ctx.print(`needs you: ${item.needsYou.reason}: ${item.needsYou.detail}`);

  if (item.criteria.length) {
    ctx.print("\ncriteria:");
    for (const c of item.criteria) {
      ctx.print(`  ${c.id}  [${c.status}]  ${c.text}`);
      if (c.command) ctx.print(`      $ ${c.command}`);
      if (c.evidence) ctx.print(`      evidence: ${c.evidence.trim().replace(/\n/g, "\n        ")}`);
    }
  }
  if (item.tasks.length) {
    ctx.print("\ntasks:");
    item.tasks.forEach((task, i) => {
      ctx.print(`  ${i + 1}. ${task.title}`);
      if (task.instructions) ctx.print(`     ${task.instructions.trim().replace(/\n/g, "\n     ")}`);
    });
  }
  if (item.notes.length) {
    ctx.print("\nnotes:");
    for (const note of item.notes) ctx.print(`  ${note.at}  ${note.author}: ${note.text}`);
  }
  if (item.body) ctx.print(`\n${item.body}`);
}

/** Epics with their stories, and standalone stories, in creation order. */
async function buildTree(ctx: Context, app: App, id: string | undefined, project?: string): Promise<TreeNode[]> {
  if (id !== undefined) {
    const item = await app.store.requireItem(id);
    return [item.type === "epic" ? { ...item, children: await app.store.children(item.id) } : item];
  }
  if (project !== undefined) await ctx.requireProject(app, project);
  const items = await app.store.listItems({ project });
  return items
    .filter((item) => !item.parent)
    .map((item) => (item.type === "epic" ? { ...item, children: items.filter((i) => i.parent === item.id) } : item))
    .sort((a, b) => a.project.localeCompare(b.project));
}

function printTree(ctx: Context, nodes: TreeNode[]): void {
  if (!nodes.length) return ctx.print("no items");
  const several = new Set(nodes.map((node) => node.project)).size > 1;
  const rows: string[][] = [];
  const row = (item: Item, prefix: string) =>
    rows.push([`${prefix}${marker(item)} ${item.id}`, item.type, statusLabel(item), item.title]);
  const headers = new Map<number, string>();
  let project: string | undefined;
  for (const node of nodes) {
    if (several && node.project !== project) headers.set(rows.length, (project = node.project));
    row(node, "");
    node.children?.forEach((child, i) => row(child, i === node.children!.length - 1 ? "└─ " : "├─ "));
  }
  table(rows).forEach((line, i) => {
    const header = headers.get(i);
    if (header) ctx.print(header);
    ctx.print(line);
  });
}

function printInbox(ctx: Context, items: Item[]): void {
  if (!items.length) return ctx.print("inbox is empty");
  const isPlan = (item: Item) => item.status === "draft" || item.needsYou?.reason === "plan-approval";
  const several = new Set(items.map((item) => item.project)).size > 1;
  let printed = false;
  const group = (title: string, members: Item[], detail: (item: Item) => string[]) => {
    if (!members.length) return;
    if (printed) ctx.print();
    printed = true;
    ctx.print(`${title}:`);
    const rows = members.map((i) => [i.id, i.type, ...(several ? [i.project] : []), i.title]);
    table(rows).forEach((line, index) => {
      ctx.print(`  ${line}`);
      for (const extra of detail(members[index]!)) ctx.print(`      ${extra}`);
    });
  };

  group("plans to approve", items.filter(isPlan), () => []);
  group("in review", items.filter(inReview), (item) => [
    item.prUrl ?? (item.branch ? `branch ${item.branch}` : item.needsYou!.detail.split("\n")[0]!),
    `merged: loom done ${item.id}    changes wanted: loom retry ${item.id}`,
  ]);
  group(
    "needs attention",
    items.filter((item) => !isPlan(item) && !inReview(item)),
    (item) => `${item.needsYou?.reason}: ${item.needsYou?.detail.trim()}`.split("\n"),
  );
}

async function approve(ctx: Context, command: Command, id: string): Promise<void> {
  const app = await ctx.app(command);
  const allChildren = Boolean(command.optsWithGlobals().allChildren);
  const item = await app.store.requireItem(id);
  if (allChildren && item.type !== "epic") throw new LoomError("invalid", `--all-children needs an epic; ${id} is a story`);

  const approvable = item.status === "draft" || item.needsYou?.reason === "plan-approval";
  if (approvable) {
    await app.store.updateItem(id, { status: "ready" });
    ctx.print(`approved ${id}: ${item.title}`);
  } else if (item.status === "ready" || (item.status === "running" && allChildren)) {
    ctx.print(`${id} is already ${item.status}`);
  } else {
    throw new LoomError("conflict", `${id} is ${item.status}; only drafts can be approved`);
  }

  if (item.type !== "epic") return;
  const drafts = (await app.store.children(id)).filter((child) => child.status === "draft");
  if (allChildren) {
    for (const child of drafts) {
      await app.store.updateItem(child.id, { status: "ready" });
      ctx.print(`approved ${child.id}: ${child.title}`);
    }
  } else if (drafts.length) {
    const noun = drafts.length === 1 ? "story is still a draft" : "stories are still drafts";
    ctx.print(`${drafts.length} ${noun}; approve with \`loom approve ${id} --all-children\``);
  }
}

export function registerItemCommands(program: Command, ctx: Context): void {
  program
    .command("apply <file>")
    .description('create drafts from a plan (JSON file, or "-" for stdin)')
    .option("--dry-run", "validate only")
    .option("--json", "JSON output")
    .action((file: string, _opts, command: Command) => apply(ctx, command, file));

  program
    .command("list")
    .description("list items")
    .addOption(new Option("--status <status>", "filter by status").choices(STATUSES))
    .addOption(new Option("--type <type>", "filter by type").choices(["epic", "story"]))
    .option("--project <name>", "filter by project")
    .option("--parent <id>", "stories of an epic")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      if (opts.project !== undefined) await ctx.requireProject(app, opts.project);
      if (opts.parent !== undefined) await app.store.requireItem(opts.parent);
      const items = await app.store.listItems({
        project: opts.project,
        type: opts.type as ItemType | undefined,
        status: opts.status as Status | undefined,
        parent: opts.parent,
      });
      if (opts.json) return ctx.json(items);
      printItems(ctx, items, "no items");
    });

  program
    .command("show <id>")
    .description("show one item")
    .option("--json", "JSON output")
    .action(async (id: string, _opts, command: Command) => {
      const item = await (await ctx.app(command)).store.requireItem(id);
      if (command.optsWithGlobals().json) return ctx.json(item);
      show(ctx, item);
    });

  program
    .command("tree [id]")
    .description("epics with their stories, and standalone stories")
    .option("--project <name>", "filter by project")
    .option("--json", "JSON output")
    .action(async (id: string | undefined, _opts, command: Command) => {
      const opts = command.optsWithGlobals();
      const nodes = await buildTree(ctx, await ctx.app(command), id, opts.project);
      if (opts.json) return ctx.json(nodes);
      printTree(ctx, nodes);
    });

  program
    .command("ready")
    .description("items that can run now")
    .option("--project <name>", "filter by project")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      if (opts.project !== undefined) await ctx.requireProject(app, opts.project);
      const items = await app.store.ready({ project: opts.project });
      if (opts.json) return ctx.json(items);
      printItems(ctx, items, "nothing ready");
    });

  program
    .command("inbox")
    .description("items waiting on you")
    .option("--project <name>", "filter by project")
    .option("--json", "JSON output")
    .action(async (_opts, command: Command) => {
      const app = await ctx.app(command);
      const opts = command.optsWithGlobals();
      if (opts.project !== undefined) await ctx.requireProject(app, opts.project);
      const items = await app.store.inbox(opts.project);
      if (opts.json) return ctx.json(items);
      printInbox(ctx, items);
    });

  program
    .command("approve <id>")
    .description("draft → ready")
    .option("--all-children", "also approve an epic's draft stories")
    .action((id: string, _opts, command: Command) => approve(ctx, command, id));

  program
    .command("drop <id>")
    .description("drop an item")
    .action(async (id: string, _opts, command: Command) => {
      const item = await (await ctx.app(command)).store.updateItem(id, { status: "dropped" });
      ctx.print(`dropped ${id}: ${item.title}`);
    });

  program
    .command("retry <id>")
    .description("needs-you → ready")
    .action(async (id: string, _opts, command: Command) => {
      const app = await ctx.app(command);
      const item = await app.store.requireItem(id);
      if (item.status !== "needs-you") {
        throw new LoomError("conflict", `${id} is ${item.status}; only needs-you items can be retried`);
      }
      await app.store.updateItem(id, { status: "ready", clear: ["needsYou"] });
      ctx.print(`${id} is ready again: ${item.title}`);
      if (inReview(item)) ctx.print("the next run continues on its branch; add review comments with `loom note`");
    });

  program
    .command("done <id>")
    .description("mark an in-review item as merged")
    .action(async (id: string, _opts, command: Command) => {
      const app = await ctx.app(command);
      const item = await (await ctx.markMerged())(app, id);
      ctx.print(`${id} is done: ${item.title}`);
    });

  program
    .command("note <id> <text...>")
    .description("add a note to an item")
    .action(async (id: string, text: string[], _opts, command: Command) => {
      await (await ctx.app(command)).store.addNote(id, "user", text.join(" "));
      ctx.print(`noted on ${id}`);
    });

  program
    .command("edit <id>")
    .description("open the item file in $EDITOR")
    .action(async (id: string, _opts, command: Command) => {
      const app = await ctx.app(command);
      const item = await app.store.requireItem(id);
      await ctx.edit(join(app.store.projectDir(item.project), "items", `${id}.md`));
      await app.store.requireItem(id); // throws if the file no longer parses
      ctx.print(`saved ${id}`);
    });
}
