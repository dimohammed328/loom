/** REST endpoints. Paths and shapes are what web/src/api/client.ts calls. */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { normalizePlan } from "../core/plan.ts";
import {
  type App,
  type Config,
  type DeepPartial,
  type Item,
  type ItemFilter,
  LoomError,
  type RunFilter,
  STATUSES,
  type Status,
} from "../core/types.ts";
import type { Change } from "./changes.ts";
import type { ServerDeps } from "./deps.ts";
import type { Groomer } from "./groom.ts";
import { type Body, Router } from "./http.ts";
import * as input from "./input.ts";
import type { Jobs } from "./jobs.ts";
import type { Outcomes } from "./outcomes.ts";
import type { ApplyResponse, AuditFile, ProjectDetail, RunDetail } from "./protocol.ts";
import { configLayers, configView, inbox, itemDetail, projectSummary, projectTree, requireProject } from "./views.ts";

export interface ApiParts {
  app: App;
  deps: ServerDeps;
  jobs: Jobs;
  groomer: Groomer;
  outcomes: Outcomes;
  notify(change: Change): void;
}

function oneOf<T extends string>(value: string | null, allowed: readonly T[], name: string): T | undefined {
  if (value === null || value === "") return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new LoomError("invalid", `${name} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

export function createApi({ app, deps, jobs, groomer, outcomes, notify }: ApiParts): Router {
  const { store, runlog } = app;
  const router = new Router();

  const itemChanged = (item: Item): Item => {
    notify({ type: "item-changed", project: item.project, id: item.id });
    return item;
  };

  /** Extra overrides for one run, checked against the project's config. */
  const runOverrides = async (body: Body, project?: string, itemId?: string): Promise<DeepPartial<Config> | undefined> => {
    if (body.overrides === undefined || body.overrides === null) return undefined;
    const item = itemId === undefined ? undefined : await store.getItem(itemId);
    return input.overrides(body.overrides, await configLayers(app, project, item), "run");
  };

  const requireStatus = (item: Item, status: Status, action: string): void => {
    if (item.status !== status) throw new LoomError("conflict", `cannot ${action} an item that is ${item.status}`);
  };

  // ── projects ──

  router.on("GET", "/api/projects", async () =>
    Promise.all((await store.listProjects()).map((project) => projectSummary(app, project))),
  );

  const projectDetail = async (name: string): Promise<ProjectDetail> => ({
    ...(await projectSummary(app, await requireProject(app, name))),
    context: await store.readContext(name),
  });

  router.on("GET", "/api/projects/:name", ({ params }) => projectDetail(params.name!));

  router.on("PATCH", "/api/projects/:name", async ({ params, body }) => {
    const name = params.name!;
    await requireProject(app, name);
    const unknown = Object.keys(body).filter((key) => key !== "checks" && key !== "overrides");
    if (unknown.length) throw new LoomError("invalid", `cannot edit: ${unknown.join(", ")}`);
    await store.updateProject(name, {
      ...(body.checks !== undefined && { checks: input.checks(body.checks) }),
      ...(body.overrides !== undefined && {
        overrides: input.overrides(body.overrides, await configLayers(app), "project") ?? {},
      }),
    });
    notify({ type: "project-changed", project: name });
    return projectDetail(name);
  });

  router.on("GET", "/api/projects/:name/context", async ({ params }) => {
    await requireProject(app, params.name!);
    return { text: await store.readContext(params.name!) };
  });

  router.on("PUT", "/api/projects/:name/context", async ({ params, body }) => {
    const text = input.text(body.text, "text");
    await store.writeContext(params.name!, text);
    notify({ type: "project-changed", project: params.name! });
    return { text };
  });

  router.on("GET", "/api/projects/:name/tree", ({ params }) => projectTree(app, params.name!));

  router.on("GET", "/api/projects/:name/inbox", async ({ params }) => {
    await requireProject(app, params.name!);
    return inbox(app, params.name!);
  });

  router.on("GET", "/api/inbox", () => inbox(app));

  // ── items ──

  router.on("GET", "/api/items", ({ query }) => {
    const statuses = (query.get("status") ?? "").split(",").filter(Boolean);
    const filter: ItemFilter = {
      project: query.get("project") || undefined,
      parent: query.get("parent") || undefined,
      type: oneOf(query.get("type"), ["epic", "story"], "type"),
      status: statuses.length ? statuses.map((status) => oneOf(status, STATUSES, "status")!) : undefined,
    };
    return store.listItems(filter);
  });

  router.on("GET", "/api/items/:id", ({ params }) => itemDetail(app, params.id!));

  router.on("PATCH", "/api/items/:id", async ({ params, body }) => {
    const item = await store.requireItem(params.id!);
    if (jobs.isBusy(item)) throw new LoomError("conflict", "this item is being run");
    const layers = (await configLayers(app, item.project, item)).filter((layer) => layer.source !== "item");
    return itemChanged(await store.updateItem(item.id, input.itemPatch(body, item, layers)));
  });

  router.on("POST", "/api/items/:id/approve", async ({ params, body }) => {
    const item = await store.requireItem(params.id!);
    const drafts = body.children ? (await store.children(item.id)).filter((child) => child.status === "draft") : [];
    // An epic that is already approved can still have new draft stories to approve.
    if (!drafts.length) requireStatus(item, "draft", "approve");
    const updated = item.status === "draft" ? await store.updateItem(item.id, { status: "ready" }) : item;
    for (const child of drafts) itemChanged(await store.updateItem(child.id, { status: "ready" }));
    return itemChanged(updated);
  });

  router.on("POST", "/api/items/:id/drop", async ({ params, body }) => {
    const item = await store.requireItem(params.id!);
    const children = body.children ? await store.children(item.id) : [];
    const targets = [...children.filter((child) => child.status !== "done"), item];
    if (targets.some((target) => jobs.isBusy(target))) throw new LoomError("conflict", "stop the run first");
    for (const target of targets) itemChanged(await store.updateItem(target.id, { status: "dropped" }));
    return store.requireItem(item.id);
  });

  router.on("POST", "/api/items/:id/retry", async ({ params, body }) => {
    const item = await store.requireItem(params.id!);
    requireStatus(item, "needs-you", "retry");
    if (jobs.isBusy(item)) throw new LoomError("conflict", "this item is being run");
    const note = input.optionalText(body.note, "note");
    if (note?.trim()) await store.addNote(item.id, "user", note);
    return itemChanged(await store.updateItem(item.id, { status: "ready" }));
  });

  router.on("POST", "/api/items/:id/merged", async ({ params }) => {
    const item = await store.requireItem(params.id!);
    requireStatus(item, "needs-you", "mark as merged");
    if (item.needsYou?.reason !== "review") throw new LoomError("conflict", "this item is not in review");
    if (jobs.isBusy(item)) throw new LoomError("conflict", "this item is being run");
    await deps.markMerged(app, item.id);
    return itemChanged(await store.requireItem(item.id));
  });

  router.on("POST", "/api/items/:id/notes", async ({ params, body }) =>
    itemChanged(await store.addNote(params.id!, "user", input.requiredText(body.text, "text"))),
  );

  router.on("POST", "/api/items/:id/run", async ({ params, body }) => {
    const item = await store.requireItem(params.id!);
    return jobs.startRun(item.id, await runOverrides(body, item.project, item.id));
  });

  router.on("GET", "/api/ready", ({ query }) => store.ready({ project: query.get("project") || undefined }));

  router.on("POST", "/api/drain", async ({ body }) => {
    const project = input.optionalText(body.project, "project");
    return jobs.startDrain(project, await runOverrides(body, project));
  });

  router.on("POST", "/api/plans/apply", async ({ body }): Promise<ApplyResponse> => {
    const result = await store.apply(normalizePlan(body.plan), { dryRun: body.dryRun === true });
    if (result.ok) for (const { id } of result.created) itemChanged(await store.requireItem(id));
    return result;
  });

  // ── runs ──

  router.on("GET", "/api/runs", ({ query }) => {
    const limit = query.get("limit");
    if (limit && !/^\d+$/.test(limit)) throw new LoomError("invalid", "limit must be a whole number");
    const filter: RunFilter = {
      project: query.get("project") || undefined,
      itemId: query.get("itemId") || undefined,
      kind: oneOf(query.get("kind"), ["run", "eval", "groom", "audit"], "kind"),
      outcome: oneOf(query.get("outcome"), ["running", "done", "needs-you", "failed", "aborted"], "outcome"),
      limit: limit ? Number(limit) : undefined,
    };
    return runlog.list(filter);
  });

  const requireRun = async (id: string): Promise<RunDetail> => {
    const run = await runlog.get(id);
    if (!run) throw new LoomError("not-found", `run not found: ${id}`);
    return run;
  };

  router.on("GET", "/api/runs/:id", ({ params }) => requireRun(params.id!));

  router.on("GET", "/api/runs/:id/transcripts/:invocation", async ({ params }) => {
    const transcript = await runlog.readTranscript(params.id!, params.invocation!);
    if (transcript === undefined) throw new LoomError("not-found", "no transcript for this invocation");
    return new Response(transcript, { headers: { "content-type": "text/plain; charset=utf-8" } });
  });

  router.on("POST", "/api/runs/query", async ({ body }) => ({
    rows: await runlog.query(input.requiredText(body.sql, "sql"), Array.isArray(body.params) ? body.params : []),
  }));

  router.on("POST", "/api/runs/:id/abort", async ({ params }) => {
    if (groomer.has(params.id!)) {
      groomer.get(params.id!).interrupt();
      return null;
    }
    await requireRun(params.id!);
    return jobs.abortRun(params.id!);
  });

  router.on("POST", "/api/runs/:id/eval", async ({ params, body }) => {
    const { record } = await requireRun(params.id!);
    if (record.kind !== "run" && record.kind !== "eval") {
      throw new LoomError("invalid", `a ${record.kind} run cannot be replayed`);
    }
    // A replay changes the recorded config of the original, not today's.
    const below = [{ source: "original run", values: record.config }];
    const overrides = input.overrides(body.overrides, below, "replay") ?? {};
    return jobs.start(
      "eval",
      { project: record.project, itemId: record.itemId, evalOf: record.id },
      (options) => deps.runEval(app, record.id, overrides, options),
    );
  });

  // ── background jobs ──

  router.on("GET", "/api/jobs", () => jobs.list());
  router.on("GET", "/api/jobs/:id", ({ params }) => jobs.get(params.id!));
  router.on("POST", "/api/jobs/:id/abort", ({ params }) => jobs.abort(params.id!));

  router.on("POST", "/api/outcomes", async ({ body }) => {
    const project = input.optionalText(body.project, "project");
    if (project) await requireProject(app, project);
    return jobs.start("outcomes", { project }, () => outcomes.refresh(project));
  });

  router.on("POST", "/api/projects/:name/audits", async ({ params, body }) => {
    const project = params.name!;
    await requireProject(app, project);
    const focus = input.optionalText(body.focus, "focus");
    return jobs.start("audit", { project }, ({ signal }) =>
      deps.runAudit(app, project, {
        focus,
        invoke: (ctx, ...rest) => deps.invokeRole({ ...ctx, signal }, ...rest),
      }),
    );
  });

  router.on("GET", "/api/projects/:name/audits", async ({ params }): Promise<AuditFile[]> => {
    await requireProject(app, params.name!);
    const dir = join(store.projectDir(params.name!), "audits");
    const names = await readdir(dir).catch(() => []);
    const files = await Promise.all(
      names
        .filter((name) => /^[^.].*\.md$/.test(name))
        .map(async (name) => ({ name, modifiedAt: (await stat(join(dir, name))).mtime.toISOString() })),
    );
    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  });

  router.on("GET", "/api/projects/:name/audits/:file", async ({ params }) => {
    const { name, file } = params as { name: string; file: string };
    await requireProject(app, name);
    const report = Bun.file(join(store.projectDir(name), "audits", file));
    if (!/^[^./\\][^/\\]*\.md$/.test(file) || !(await report.exists())) {
      throw new LoomError("not-found", `no audit report named "${file}"`);
    }
    return { name: file, text: await report.text() };
  });

  // ── config and health ──

  router.on("GET", "/api/config", ({ query }) =>
    configView(app, { project: query.get("project") || undefined, item: query.get("item") || undefined }),
  );

  router.on("GET", "/api/doctor", () => deps.doctor(app));

  // ── grooming ──

  router.on("GET", "/api/groom", () => groomer.list());
  router.on("POST", "/api/groom", ({ body }) =>
    groomer.create(input.requiredText(body.project, "project"), input.optionalText(body.message, "message")),
  );
  router.on("GET", "/api/groom/:id", ({ params }) => groomer.get(params.id!).snapshot());
  router.on("POST", "/api/groom/:id/validate", ({ params, body }) => groomer.get(params.id!).validate(body.plan));
  router.on("POST", "/api/groom/:id/approve", ({ params, body }) =>
    groomer.get(params.id!).approve(body.plan, body.ready === true),
  );
  router.on("POST", "/api/groom/:id/close", async ({ params }) => {
    await groomer.close(params.id!);
    return null;
  });

  return router;
}
