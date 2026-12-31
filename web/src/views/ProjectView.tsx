import { useMemo, useState } from "react";
import type { Item } from "../../../src/core/types.ts";
import type { ProjectTree } from "../../../src/server/protocol.ts";
import { api } from "../api/client.ts";
import { useAction, useResource } from "../api/hooks.ts";
import { useJobs } from "../api/jobs.tsx";
import { Button, Empty, Pending, PrLink, Section, Time } from "../components/Common.tsx";
import { Graph, type GraphNodeItem } from "../components/Graph.tsx";
import { ApproveButton, RunButton } from "../components/ItemActions.tsx";
import { type ShownStatus, shownStatus, STATUS_LABEL, StatusBar, StatusTag } from "../components/Status.tsx";
import { href, navigate } from "../router.ts";

const GROUPS: ShownStatus[] = ["needs-you", "in-review", "running", "ready", "draft", "done", "dropped"];
const CLOSED: ShownStatus[] = ["done", "dropped"];

const useTree = (project: string) =>
  useResource(`tree:${project}`, () => api.tree(project), (m) => m.type === "item-changed" && m.project === project);

interface Row {
  item: Item;
  stories: Item[];
}

const topLevel = (tree: ProjectTree): Row[] => [
  ...tree.epics.map(({ epic, stories }) => ({ item: epic, stories })),
  ...tree.stories.map((item) => ({ item, stories: [] })),
];

export function ProjectWork({ project }: { project: string }) {
  const { data: tree, error } = useTree(project);
  const { jobs } = useJobs();
  const { busy, run } = useAction();
  const [showClosed, setShowClosed] = useState(false);
  if (!tree) return <Pending error={error} what={project} />;

  const rows = topLevel(tree);
  const titles = new Map(rows.flatMap(({ item, stories }) => [item, ...stories]).map((item) => [item.id, item]));
  const startable = rows.filter(({ item }) => tree.ready.includes(item.id)).length;
  const draining = jobs.find((job) => job.kind === "drain" && job.status === "running" && (!job.project || job.project === project));
  const closed = rows.filter(({ item }) => CLOSED.includes(item.status)).length;

  return (
    <div className="page wide">
      <div className="page-head">
        <h1>{project}</h1>
        <span className="spacer" />
        {draining ? (
          <Button onClick={() => run(() => api.abortJob(draining.id))}>Stop running everything</Button>
        ) : (
          <Button disabled={busy || startable === 0} onClick={() => run(() => api.drain(project))}>
            Run everything ready{startable > 0 && ` (${startable})`}
          </Button>
        )}
        <a className="btn primary" href={href.project(project, "groom")}>
          Plan new work
        </a>
      </div>

      {rows.length === 0 && (
        <Empty>
          <p>No work here yet. Describe what you want built and review the plan before anything runs.</p>
          <a className="btn primary" href={href.project(project, "groom")}>
            Plan new work
          </a>
        </Empty>
      )}

      {GROUPS.filter((status) => showClosed || !CLOSED.includes(status)).map((status) => {
        const group = rows
          .filter(({ item }) => shownStatus(item) === status)
          .sort((a, b) => (CLOSED.includes(status) ? b.item.updatedAt.localeCompare(a.item.updatedAt) : 0));
        return group.length === 0 ? null : (
          <Section key={status} title={STATUS_LABEL[status]} count={group.length}>
            <div className="card list">
              {group.map((row) => (
                <WorkRow key={row.item.id} row={row} titles={titles} ready={tree.ready} />
              ))}
            </div>
          </Section>
        );
      })}

      {closed > 0 && (
        <Button kind="quiet" onClick={() => setShowClosed(!showClosed)}>
          {showClosed ? "Hide" : "Show"} done and dropped ({closed})
        </Button>
      )}
    </div>
  );
}

function WorkRow({ row: { item, stories }, titles, ready }: { row: Row; titles: Map<string, Item>; ready: string[] }) {
  const [open, setOpen] = useState(!CLOSED.includes(item.status));
  const drafts = stories.filter((story) => story.status === "draft");
  const done = stories.filter((story) => story.status === "done").length;
  return (
    <>
      <div className="list-row">
        {stories.length > 0 ? (
          <button className="icon-btn" aria-expanded={open} aria-label={`Stories of ${item.title}`} onClick={() => setOpen(!open)}>
            <span className={open ? "chevron open" : "chevron"}>›</span>
          </button>
        ) : (
          <span className="chevron-space" />
        )}
        <a className={item.type === "epic" ? "row-title epic" : "row-title"} href={href.item(item.id)}>
          {item.title}
        </a>
        <RowInfo item={item} titles={titles} />
        <span className="spacer" />
        {stories.length > 0 && (
          <>
            <StatusBar items={stories} />
            <span className="muted tabular">
              {done}/{stories.length}
            </span>
          </>
        )}
        {(item.status === "draft" || (item.status !== "done" && drafts.length > 0)) && <ApproveButton item={item} drafts={drafts} />}
        {(ready.includes(item.id) || item.status === "running") && <RunButton item={item} />}
      </div>
      {open &&
        stories.map((story) => (
          <div key={story.id} className="list-row child">
            <StatusTag status={shownStatus(story)} />
            <a className="row-title" href={href.item(story.id)}>
              {story.title}
            </a>
            <RowInfo item={story} titles={titles} />
          </div>
        ))}
    </>
  );
}

/** What is going on with an item right now, in a few words. */
function RowInfo({ item, titles }: { item: Item; titles: Map<string, Item> }) {
  const { byItem } = useJobs();
  const live = byItem.get(item.id);
  if (live) {
    return (
      <a className="activity" href={href.run(live.runId)}>
        <span className="dot pulse" /> {live.role ?? "starting"}
        {live.activity && `: ${live.activity}`}
      </a>
    );
  }
  const blockers = CLOSED.includes(item.status)
    ? []
    : item.dependsOn.filter((id) => titles.get(id)?.status !== "done").map((id) => titles.get(id)?.title ?? id);
  if (blockers.length) return <span className="muted ellipsis">after {blockers.join(", ")}</span>;
  if (item.prUrl) return <PrLink url={item.prUrl} />;
  return (
    <span className="muted">
      <Time at={item.updatedAt} />
    </span>
  );
}

export function ProjectGraph({ project }: { project: string }) {
  const { data: tree, error } = useTree(project);
  const { byItem } = useJobs();
  const [chosen, setChosen] = useState<string>();
  const scope = tree?.epics.find(({ epic }) => epic.id === chosen);

  const nodes = useMemo((): GraphNodeItem[] => {
    if (!tree) return [];
    const items = scope ? scope.stories : topLevel(tree).map((row) => row.item);
    return items
      .filter((item) => item.status !== "dropped")
      .map((item) => ({
        id: item.id,
        title: item.title,
        status: shownStatus(item),
        dependsOn: item.dependsOn,
        live: byItem.has(item.id),
        ...(item.type === "epic" && { detail: `${STATUS_LABEL[shownStatus(item)]} · epic` }),
      }));
  }, [tree, scope, byItem]);

  if (!tree) return <Pending error={error} what={project} />;
  return (
    <div className="graph-page">
      <div className="graph-bar">
        <label>
          Show{" "}
          <select value={scope?.epic.id ?? ""} onChange={(e) => setChosen(e.target.value || undefined)}>
            <option value="">Epics and standalone stories</option>
            {tree.epics.map(({ epic, stories }) => (
              <option key={epic.id} value={epic.id}>
                {epic.title} ({stories.length})
              </option>
            ))}
          </select>
        </label>
        {scope && <a href={href.item(scope.epic.id)}>Open epic</a>}
      </div>
      {nodes.length ? (
        <Graph items={nodes} onOpen={(id) => navigate(href.item(id))} />
      ) : (
        <Empty>{scope ? "This epic has no stories." : "No work here yet."}</Empty>
      )}
    </div>
  );
}
