/** Read models the pages need, assembled from the store and the run log. */
import { DEFAULT_CONFIG, loadUserConfig, mergeConfig } from "../config/index.ts";
import { type App, type ConfigLayer, type Item, LoomError, type Project } from "../core/types.ts";
import type { ConfigView, Inbox, ItemDetail, ProjectSummary, ProjectTree } from "./protocol.ts";

export async function requireProject(app: App, name: string): Promise<Project> {
  const project = await app.store.getProject(name);
  if (!project) throw new LoomError("not-found", `no project named "${name}"`);
  return project;
}

export async function projectSummary(app: App, project: Project): Promise<ProjectSummary> {
  const counts: ProjectSummary["counts"] = {};
  for (const item of await app.store.listItems({ project: project.name })) {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
  }
  return { ...project, checkout: await app.store.getCheckout(project.name), counts };
}

export async function projectTree(app: App, project: string): Promise<ProjectTree> {
  await requireProject(app, project);
  const items = await app.store.listItems({ project });
  const epics = items.filter((item) => item.type === "epic");
  const epicIds = new Set(epics.map((epic) => epic.id));
  return {
    epics: epics.map((epic) => ({ epic, stories: items.filter((item) => item.parent === epic.id) })),
    stories: items.filter((item) => item.type === "story" && !(item.parent && epicIds.has(item.parent))),
    ready: (await app.store.ready({ project })).map((item) => item.id),
  };
}

export async function inbox(app: App, project?: string): Promise<Inbox> {
  const waiting = await app.store.inbox(project);
  const drafts = waiting.filter((item) => item.status === "draft");
  const draftIds = new Set(drafts.map((item) => item.id));
  const stopped = waiting.filter((item) => item.status === "needs-you");
  return {
    approve: drafts
      .filter((item) => !(item.parent && draftIds.has(item.parent)))
      .map((item) => ({ item, children: drafts.filter((child) => child.parent === item.id) })),
    needsYou: stopped.filter((item) => item.needsYou?.reason !== "review"),
    review: stopped.filter((item) => item.needsYou?.reason === "review"),
  };
}

export async function itemDetail(app: App, id: string): Promise<ItemDetail> {
  const item = await app.store.requireItem(id);
  const siblings = await app.store.listItems({ project: item.project });
  const byId = new Map(siblings.map((other) => [other.id, other]));
  return {
    item,
    parent: item.parent ? byId.get(item.parent) : undefined,
    children: siblings.filter((other) => other.parent === id),
    dependsOn: item.dependsOn.flatMap((dep) => byId.get(dep) ?? []),
    dependents: siblings.filter((other) => other.dependsOn.includes(id)),
    runs: await app.runlog.list({ itemId: id }),
  };
}

/** The layers `App.resolveConfig` merges, for showing where a value comes from. */
export async function configLayers(app: App, project?: string, item?: Item): Promise<ConfigLayer[]> {
  const layers: ConfigLayer[] = [
    { source: "defaults", values: DEFAULT_CONFIG },
    { source: "user", values: await loadUserConfig(app.store.root) },
  ];
  if (project !== undefined) {
    layers.push({ source: "project", values: (await requireProject(app, project)).overrides ?? {} });
  }
  if (item?.parent) {
    layers.push({ source: "epic", values: (await app.store.getItem(item.parent))?.overrides ?? {} });
  }
  if (item) layers.push({ source: "item", values: item.overrides ?? {} });
  return layers;
}

export async function configView(app: App, query: { project?: string; item?: string }): Promise<ConfigView> {
  const item = query.item === undefined ? undefined : await app.store.requireItem(query.item);
  const project = item?.project ?? query.project;
  const layers = await configLayers(app, project, item);
  const resolved = project === undefined ? mergeConfig(layers) : await app.resolveConfig(item?.id, project);
  // The scripted backend is for tests.
  const backends = Object.keys(app.backends).filter((name) => name !== "fake");
  return { resolved, layers, backends };
}
