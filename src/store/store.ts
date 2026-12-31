import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  LoomError,
  STATUSES,
  type ApplyResult,
  type Item,
  type ItemFilter,
  type ItemPatch,
  type NewItem,
  type Plan,
  type Project,
  type Store,
} from "../core/types.ts";
import { listDir, readText, writeAtomic } from "./fs.ts";
import { findPath } from "./graph.ts";
import { newId } from "./ids.ts";
import { parseItem, serializeItem } from "./item-file.ts";
import { resolveLoomDir } from "./paths.ts";
import { validatePlan, type Draft } from "./plan.ts";
import { normalizeRemote } from "./remote.ts";
import { stringifyToml } from "./toml.ts";

const PROJECT_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const ITEM_FILE = /^([a-z0-9]+)\.md$/;

const byAge = (a: Item, b: Item) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
const now = () => new Date().toISOString();

function parseToml(path: string): Record<string, any> | undefined {
  const source = readText(path);
  if (source === undefined) return undefined;
  try {
    return Bun.TOML.parse(source) as Record<string, any>;
  } catch (error) {
    throw new LoomError("invalid", `${path}: bad TOML: ${(error as Error).message}`);
  }
}

class FileStore implements Store {
  constructor(readonly root: string) {}

  // ── paths ──

  projectDir(project: string): string {
    this.checkName(project);
    return join(this.root, "projects", project);
  }

  runsDir(project: string): string {
    return join(this.projectDir(project), "runs");
  }

  worktreesDir(project: string): string {
    this.checkName(project);
    return join(this.root, "worktrees", project);
  }

  private itemPath(project: string, id: string): string {
    return join(this.projectDir(project), "items", `${id}.md`);
  }

  private checkName(name: string): void {
    if (!PROJECT_NAME.test(name)) {
      throw new LoomError("invalid", `invalid project name "${name}" (must match ${PROJECT_NAME.source})`);
    }
  }

  // ── projects ──

  private loadProject(name: string): Project | undefined {
    if (!PROJECT_NAME.test(name)) return undefined;
    const data = parseToml(join(this.projectDir(name), "project.toml"));
    if (!data) return undefined;
    const project: Project = {
      name,
      repo: data.repo ?? "",
      defaultBranch: data.default_branch ?? "main",
      checks: ((data.checks ?? []) as Record<string, any>[]).map((c) => ({
        name: c.name,
        command: c.command,
        ...(c.timeout_seconds !== undefined && { timeoutSeconds: c.timeout_seconds }),
      })),
    };
    if (data.overrides) project.overrides = data.overrides;
    return project;
  }

  private saveProject(project: Project): Project {
    const stored = { ...project, repo: normalizeRemote(project.repo), checks: project.checks ?? [] };
    const toml = stringifyToml({
      repo: stored.repo,
      default_branch: stored.defaultBranch,
      checks: stored.checks.map((c) => ({ name: c.name, command: c.command, timeout_seconds: c.timeoutSeconds })),
      overrides: stored.overrides,
    });
    writeAtomic(join(this.projectDir(stored.name), "project.toml"), toml);
    return this.loadProject(stored.name)!;
  }

  private requireProject(name: string): Project {
    const project = this.loadProject(name);
    if (!project) throw new LoomError("not-found", `no project named "${name}"`);
    return project;
  }

  private projectNames(): string[] {
    return listDir(join(this.root, "projects")).filter((name) => PROJECT_NAME.test(name));
  }

  async listProjects(): Promise<Project[]> {
    return this.projectNames().flatMap((name) => this.loadProject(name) ?? []);
  }

  async getProject(name: string): Promise<Project | undefined> {
    return this.loadProject(name);
  }

  async createProject(project: Project): Promise<Project> {
    this.checkName(project.name);
    if (this.loadProject(project.name)) {
      throw new LoomError("duplicate", `project "${project.name}" already exists`);
    }
    return this.saveProject(project);
  }

  async updateProject(name: string, patch: Partial<Omit<Project, "name">>): Promise<Project> {
    const current = this.requireProject(name);
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    return this.saveProject({ ...current, ...defined, name });
  }

  async projectForRemote(remoteUrl: string): Promise<Project | undefined> {
    const wanted = normalizeRemote(remoteUrl);
    if (!wanted) return undefined;
    return (await this.listProjects()).find((p) => normalizeRemote(p.repo) === wanted);
  }

  async readContext(project: string): Promise<string> {
    return readText(join(this.projectDir(project), "context.md")) ?? "";
  }

  async writeContext(project: string, text: string): Promise<void> {
    this.requireProject(project);
    writeAtomic(join(this.projectDir(project), "context.md"), text);
  }

  // ── items ──

  private readItem(project: string, id: string): Item | undefined {
    const path = this.itemPath(project, id);
    const source = readText(path);
    return source === undefined ? undefined : parseItem(source, id, project, path);
  }

  private loadItems(project?: string): Item[] {
    const projects = project === undefined ? this.projectNames() : [project];
    return projects
      .filter((name) => PROJECT_NAME.test(name))
      .flatMap((name) =>
        listDir(join(this.projectDir(name), "items")).flatMap((file) => {
          const id = ITEM_FILE.exec(file)?.[1];
          return (id && this.readItem(name, id)) || [];
        }),
      )
      .sort(byAge);
  }

  private findItem(id: string): Item | undefined {
    if (!ITEM_FILE.test(`${id}.md`)) return undefined;
    for (const project of this.projectNames()) {
      const item = this.readItem(project, id);
      if (item) return item;
    }
    return undefined;
  }

  private mustFind(id: string): Item {
    const item = this.findItem(id);
    if (!item) throw new LoomError("not-found", `no item with id "${id}"`);
    return item;
  }

  private writeItem(item: Item): Item {
    const path = this.itemPath(item.project, item.id);
    const source = serializeItem(item);
    writeAtomic(path, source);
    // Return what is now on disk: a detached snapshot.
    return parseItem(source, item.id, item.project, path);
  }

  /** Ids in use anywhere in the store, read from file names. */
  private takenIds(): Set<string> {
    return new Set(
      this.projectNames().flatMap((project) =>
        listDir(join(this.projectDir(project), "items")).flatMap((file) => ITEM_FILE.exec(file)?.[1] ?? []),
      ),
    );
  }

  private allocateId(taken: Set<string>): string {
    let id = newId();
    while (taken.has(id)) id = newId();
    taken.add(id);
    return id;
  }

  private checkStatus(item: Item): void {
    if (!STATUSES.includes(item.status)) {
      throw new LoomError("invalid", `unknown status "${item.status}" (expected ${STATUSES.join(", ")})`);
    }
  }

  private checkParent(item: Item): void {
    if (item.parent === undefined) return;
    if (item.type !== "story") throw new LoomError("invalid", "only stories can have a parent");
    const parent = this.mustFind(item.parent);
    if (parent.type !== "epic" || parent.project !== item.project) {
      throw new LoomError("invalid", `parent "${item.parent}" is not an epic in project "${item.project}"`);
    }
  }

  private checkDependencies(item: Item): void {
    if (item.dependsOn.length === 0) return;
    const items = new Map(this.loadItems().map((i) => [i.id, i]));
    items.set(item.id, item);
    for (const id of item.dependsOn) {
      const target = items.get(id);
      if (!target) throw new LoomError("not-found", `no item with id "${id}" to depend on`);
      const path = findPath(id, item.id, (next) => items.get(next)?.dependsOn ?? []);
      if (path) throw new LoomError("cycle", `dependency cycle: ${[item.id, ...path].join(" -> ")}`);
      if (target.type !== item.type || target.project !== item.project) {
        throw new LoomError(
          "invalid",
          `"${item.id}" (${item.type}) can only depend on ${item.type} items in project "${item.project}", not "${id}"`,
        );
      }
    }
  }

  async listItems(filter: ItemFilter = {}): Promise<Item[]> {
    const { project, type, status, parent } = filter;
    const statuses = status === undefined ? undefined : [status].flat();
    return this.loadItems(project).filter(
      (item) =>
        (type === undefined || item.type === type) &&
        (statuses === undefined || statuses.includes(item.status)) &&
        (parent === undefined || item.parent === parent),
    );
  }

  async getItem(id: string): Promise<Item | undefined> {
    return this.findItem(id);
  }

  async requireItem(id: string): Promise<Item> {
    return this.mustFind(id);
  }

  async createItem(input: NewItem): Promise<Item> {
    this.requireProject(input.project);
    if (input.type !== "epic" && input.type !== "story") {
      throw new LoomError("invalid", `unknown item type "${input.type}"`);
    }
    if (!input.title?.trim()) throw new LoomError("invalid", "an item needs a title");
    const at = now();
    const item: Item = {
      id: this.allocateId(this.takenIds()),
      project: input.project,
      type: input.type,
      title: input.title,
      status: input.status ?? "draft",
      parent: input.parent,
      dependsOn: [...new Set(input.dependsOn ?? [])],
      criteria: input.criteria ?? [],
      tasks: input.tasks ?? [],
      notes: [],
      overrides: input.overrides,
      createdAt: at,
      updatedAt: at,
      body: input.body ?? "",
    };
    this.checkStatus(item);
    this.checkParent(item);
    this.checkDependencies(item);
    return this.writeItem(item);
  }

  async updateItem(id: string, patch: ItemPatch): Promise<Item> {
    const { clear = [], ...changes } = patch;
    const defined = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
    const item: Item = { ...this.mustFind(id), ...defined, updatedAt: now() };
    for (const field of clear) delete item[field];
    item.dependsOn = [...new Set(item.dependsOn)];

    this.checkStatus(item);
    if (item.status !== "needs-you") delete item.needsYou;
    if (!item.title.trim()) throw new LoomError("invalid", "an item needs a title");
    if (patch.parent !== undefined) this.checkParent(item);
    if (patch.dependsOn !== undefined) this.checkDependencies(item);
    return this.writeItem(item);
  }

  async addNote(id: string, author: string, text: string): Promise<Item> {
    const item = this.mustFind(id);
    const at = now();
    item.notes.push({ at, author, text });
    item.updatedAt = at;
    return this.writeItem(item);
  }

  async children(epicId: string): Promise<Item[]> {
    return this.listItems({ parent: epicId });
  }

  // ── graph ──

  async ready(filter: { project?: string; parent?: string; type?: Item["type"] } = {}): Promise<Item[]> {
    const all = this.loadItems();
    const byId = new Map(all.map((item) => [item.id, item]));
    return all.filter((item) => {
      if (item.status !== "ready") return false;
      if (filter.project !== undefined && item.project !== filter.project) return false;
      if (filter.parent !== undefined && item.parent !== filter.parent) return false;
      if (filter.type !== undefined && item.type !== filter.type) return false;
      if (!item.dependsOn.every((id) => byId.get(id)?.status === "done")) return false;
      if (item.parent === undefined) return true;
      const epic = byId.get(item.parent)?.status;
      return epic === "ready" || epic === "running";
    });
  }

  async inbox(project?: string): Promise<Item[]> {
    const items = this.loadItems(project);
    return [...items.filter((i) => i.status === "needs-you"), ...items.filter((i) => i.status === "draft")];
  }

  async apply(plan: Plan, opts: { dryRun?: boolean } = {}): Promise<ApplyResult> {
    const existing = new Map(this.loadItems().map((item) => [item.id, item]));
    const { errors, drafts } = validatePlan(plan, (name) => this.loadProject(name) !== undefined, existing);
    if (errors.length) return { ok: false, errors };
    if (opts.dryRun) return { ok: true, created: [] };

    const taken = this.takenIds();
    const ids = new Map<Draft, string>(drafts.map((draft) => [draft, this.allocateId(taken)]));
    const refs = new Map(drafts.map((draft) => [draft.ref, ids.get(draft)!]));
    const start = Date.now();

    const items = drafts.map((draft, index): Item => {
      // One millisecond apart, so that listings keep the plan's order.
      const at = new Date(start + index).toISOString();
      return {
        id: ids.get(draft)!,
        project: plan.project,
        type: draft.type,
        title: draft.title,
        status: "draft",
        parent: draft.parentDraft ? ids.get(draft.parentDraft) : (plan.parent ?? undefined),
        dependsOn: [...new Set(draft.dependsOn.map((target) => refs.get(target) ?? target))],
        criteria: draft.criteria,
        tasks: draft.tasks,
        notes: [],
        createdAt: at,
        updatedAt: at,
        body: draft.body,
      };
    });

    const written: string[] = [];
    try {
      for (const item of items) {
        this.writeItem(item);
        written.push(this.itemPath(item.project, item.id));
      }
    } catch (error) {
      for (const path of written) if (existsSync(path)) rmSync(path);
      throw error;
    }
    return { ok: true, created: drafts.map((draft) => ({ ref: draft.ref, id: ids.get(draft)! })) };
  }

  // ── machine-local ──

  private localPath(): string {
    return join(this.root, "local.toml");
  }

  async getCheckout(project: string): Promise<string | undefined> {
    const checkouts = parseToml(this.localPath())?.checkouts;
    return checkouts && Object.hasOwn(checkouts, project) ? checkouts[project] : undefined;
  }

  async setCheckout(project: string, path: string): Promise<void> {
    this.checkName(project);
    const local = parseToml(this.localPath()) ?? {};
    local.checkouts = { ...local.checkouts, [project]: resolve(path) };
    writeAtomic(this.localPath(), stringifyToml(local));
  }
}

export function openStore(root?: string): Store {
  return new FileStore(resolve(root ?? resolveLoomDir()));
}
