import { useState } from "react";
import type { Criterion, Item, Task } from "../../../src/core/types.ts";
import type { ItemDetail } from "../../../src/server/protocol.ts";
import { api, type Overrides } from "../api/client.ts";
import { useAction, useResource, useVisitProject } from "../api/hooks.ts";
import { useJobs } from "../api/jobs.tsx";
import { AutoTextarea, Button, Details, Empty, Markdown, Pending, PrLink, Section, Time } from "../components/Common.tsx";
import { ConfigEditor, type ConfigGroup } from "../components/ConfigEditor.tsx";
import { ApproveButton, DropButton, MergedButton, RetryForm, RunButton } from "../components/ItemActions.tsx";
import { CriteriaEditor, DependencyEditor, type EditableCriterion, TasksEditor } from "../components/PlanFields.tsx";
import { isInReview, REASON_LABEL, shownStatus, StatusTag } from "../components/Status.tsx";
import { href } from "../router.ts";
import { RunsTable } from "./RunsTable.tsx";

export function ItemView({ id }: { id: string }) {
  const { data, error } = useResource(
    `item:${id}`,
    () => api.item(id),
    (m) => m.type === "item-changed" || (m.type === "job" && m.job.runIds.length > 0),
  );
  const { byItem } = useJobs();
  const [editing, setEditing] = useState(false);
  useVisitProject(data?.item.project);
  if (!data) return <Pending error={error} what="this item" />;

  const { item, parent, children } = data;
  const editable = (item.status === "draft" || item.status === "ready") && !byItem.has(id);
  const drafts = children.filter((child) => child.status === "draft");

  return (
    <div className="page wide">
      <nav className="crumbs" aria-label="Breadcrumb">
        <a href={href.project(item.project)}>{item.project}</a>
        {parent && (
          <>
            <span>/</span>
            <a href={href.item(parent.id)}>{parent.title}</a>
          </>
        )}
      </nav>

      {editing && editable ? (
        <ItemForm detail={data} onClose={() => setEditing(false)} />
      ) : (
        <div className="columns">
          <div className="column-main">
            <h1 className="item-heading">{item.title}</h1>
            <div className="row">
              <StatusTag status={shownStatus(item)} />
              <span className="muted">{item.type}</span>
              <span className="spacer" />
              <ApproveButton item={item} drafts={drafts} />
              <MergedButton item={item} />
              <RetryForm item={item} />
              <RunButton item={item} />
              {editable && <Button onClick={() => setEditing(true)}>Edit</Button>}
              <DropButton item={item} />
            </div>

            {item.needsYou && (
              <div className={isInReview(item) ? "card" : "card attention"}>
                <p className={isInReview(item) ? "reason review" : "reason"}>{REASON_LABEL[item.needsYou.reason]}</p>
                <Markdown text={item.needsYou.detail} />
                {item.needsYou.runId && <a href={href.run(item.needsYou.runId)}>See the run</a>}
              </div>
            )}

            {item.body ? <Markdown text={item.body} /> : <p className="muted">No description.</p>}

            <Section title="Criteria" count={item.criteria.length}>
              {item.criteria.length ? (
                <ul className="card list">
                  {item.criteria.map((criterion) => (
                    <CriterionRow key={criterion.id} criterion={criterion} />
                  ))}
                </ul>
              ) : (
                <p className="muted">None. Nothing will be checked beyond the project's own checks.</p>
              )}
            </Section>

            {children.length > 0 && (
              <Section title="Stories" count={children.length}>
                <div className="card list">
                  {children.map((child) => (
                    <ItemLink key={child.id} item={child} />
                  ))}
                </div>
              </Section>
            )}

            {item.tasks.length > 0 && (
              <Section title="Suggested tasks" count={item.tasks.length}>
                <ol className="card tasks">
                  {item.tasks.map((task, i) => (
                    <li key={i}>
                      <strong>{task.title}</strong>
                      {task.instructions && <Markdown text={task.instructions} />}
                    </li>
                  ))}
                </ol>
              </Section>
            )}

            <Section title="Runs" count={data.runs.length}>
              {data.runs.length ? <RunsTable runs={data.runs} /> : <p className="muted">Not run yet.</p>}
            </Section>

            <Notes item={item} />
          </div>

          <aside className="column-side">
            <Facts detail={data} />
            <ItemConfig item={item} locked={byItem.has(id)} />
          </aside>
        </div>
      )}
    </div>
  );
}

function CriterionRow({ criterion }: { criterion: Criterion }) {
  const { status } = criterion;
  return (
    <li className="criterion">
      <span className={`verdict ${status}`} role="img" aria-label={status}>
        {status === "met" ? "✓" : status === "unmet" ? "✕" : "○"}
      </span>
      <div>
        <div>{criterion.text}</div>
        {criterion.command && <code className="mono">{criterion.command}</code>}
        {criterion.evidence && (
          <Details summary={status === "met" ? "Why it counts as met" : "Evidence"}>
            <pre className="output">{criterion.evidence}</pre>
          </Details>
        )}
      </div>
      <span className="muted">{criterion.kind}</span>
    </li>
  );
}

function ItemLink({ item }: { item: Item }) {
  return (
    <div className="list-row">
      <StatusTag status={shownStatus(item)} />
      <a className="row-title" href={href.item(item.id)}>
        {item.title}
      </a>
    </div>
  );
}

function Facts({ detail: { item, dependsOn, dependents } }: { detail: ItemDetail }) {
  const links = (items: Item[]) => (
    <ul className="plain-list">
      {items.map((other) => (
        <li key={other.id}>
          <a href={href.item(other.id)}>{other.title}</a>
        </li>
      ))}
    </ul>
  );
  return (
    <dl className="card facts">
      <dt>Id</dt>
      <dd className="mono">{item.id}</dd>
      <dt>Updated</dt>
      <dd>
        <Time at={item.updatedAt} />
      </dd>
      {item.branch && (
        <>
          <dt>Branch</dt>
          <dd className="mono">{item.branch}</dd>
        </>
      )}
      {item.prUrl && (
        <>
          <dt>PR</dt>
          <dd>
            <PrLink url={item.prUrl} />
          </dd>
        </>
      )}
      {dependsOn.length > 0 && (
        <>
          <dt>After</dt>
          <dd>{links(dependsOn)}</dd>
        </>
      )}
      {dependents.length > 0 && (
        <>
          <dt>Before</dt>
          <dd>{links(dependents)}</dd>
        </>
      )}
    </dl>
  );
}

function Notes({ item }: { item: Item }) {
  const [text, setText] = useState("");
  const { busy, run } = useAction();
  return (
    <Section title="Notes" count={item.notes.length}>
      {item.notes.map((note, i) => (
        <div key={i} className="note">
          <span className="muted">
            {note.author === "user" ? "You" : note.author}, <Time at={note.at} />
          </span>
          <Markdown text={note.text} />
        </div>
      ))}
      <form
        className="note-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await run(() => api.addNote(item.id, text))) setText("");
        }}
      >
        <AutoTextarea aria-label="New note" placeholder="Add a note; agents working on this see it" value={text} onChange={setText} />
        <Button type="submit" disabled={busy || !text.trim()}>
          Add note
        </Button>
      </form>
    </Section>
  );
}

const STORY_GROUPS: ConfigGroup[] = ["worker", "validator", "resolver", "run", "git"];

function ItemConfig({ item, locked }: { item: Item; locked: boolean }) {
  const { data, error } = useResource(
    `config:${item.id}`,
    () => api.config({ item: item.id }),
    (m) => m.type === "config-changed" || m.type === "project-changed" || m.type === "item-changed",
  );
  const [draft, setDraft] = useState<Overrides>();
  const { busy, run } = useAction();
  if (!data) return <Pending error={error} what="settings" />;
  const editable = ["draft", "ready", "needs-you"].includes(item.status) && !locked;
  const saved = item.overrides ?? {};
  const { worker } = data.resolved.roles;
  return (
    <Details
      className="card"
      summary={
        <>
          Settings{" "}
          <span className="muted">
            {worker.model}, {worker.effort} effort
          </span>
        </>
      }
    >
      <ConfigEditor
        layers={data.layers}
        groups={STORY_GROUPS}
        editing="item"
        value={draft ?? saved}
        onChange={editable ? setDraft : undefined}
      />
      {draft && editable && (
        <div className="row">
          <Button
            kind="primary"
            disabled={busy}
            onClick={async () => {
              if (await run(() => api.patchItem(item.id, { overrides: draft }))) setDraft(undefined);
            }}
          >
            Save settings
          </Button>
          <Button kind="quiet" onClick={() => setDraft(undefined)}>
            Cancel
          </Button>
        </div>
      )}
    </Details>
  );
}

function ItemForm({ detail: { item }, onClose }: { detail: ItemDetail; onClose: () => void }) {
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [criteria, setCriteria] = useState<EditableCriterion[]>(item.criteria);
  const [tasks, setTasks] = useState<Task[]>(item.tasks);
  const [dependsOn, setDependsOn] = useState(item.dependsOn);
  const { data: tree } = useResource(`tree:${item.project}`, () => api.tree(item.project));
  const { busy, run } = useAction();

  const all = tree ? [...tree.epics.flatMap(({ epic, stories }) => [epic, ...stories]), ...tree.stories] : [];
  const epics = new Map(all.filter((other) => other.type === "epic").map((epic) => [epic.id, epic.title]));
  const options = all
    .filter((other) => other.type === item.type && other.id !== item.id && other.status !== "dropped")
    .map((other) => ({
      id: other.id,
      title: other.title,
      group: item.type === "epic" ? "Epics" : other.parent ? (epics.get(other.parent) ?? "Stories") : "Standalone stories",
    }));

  const save = () =>
    api.patchItem(item.id, {
      title,
      body,
      criteria: criteria.map(({ id, text, kind, command }) => ({ id, text, kind, command })),
      ...(item.type === "story" && { tasks }),
      dependsOn,
    });

  return (
    <form
      className="item-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await run(save)) onClose();
      }}
    >
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label>
        Description
        <AutoTextarea minRows={8} value={body} onChange={setBody} />
      </label>
      <div>
        <h3>Criteria</h3>
        <CriteriaEditor value={criteria} onChange={setCriteria} />
      </div>
      {item.type === "story" && (
        <div>
          <h3>Suggested tasks</h3>
          <TasksEditor value={tasks} onChange={setTasks} />
        </div>
      )}
      <div>
        <h3>Depends on</h3>
        {tree ? (
          <DependencyEditor
            value={dependsOn}
            onChange={setDependsOn}
            options={options}
            titleOf={(id) => all.find((other) => other.id === id)?.title}
          />
        ) : (
          <Empty>Loading…</Empty>
        )}
      </div>
      <div className="row">
        <Button kind="primary" type="submit" disabled={busy}>
          Save
        </Button>
        <Button kind="quiet" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
