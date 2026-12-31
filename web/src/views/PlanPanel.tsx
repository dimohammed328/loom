/** The proposed plan as an editable structure. */
import { useEffect, useMemo, useState } from "react";
import type { Plan, PlanError, PlanItem } from "../../../src/core/types.ts";
import type { GroomSnapshot, ProjectTree, Proposal } from "../../../src/server/protocol.ts";
import { api } from "../api/client.ts";
import { useAction, useResource } from "../api/hooks.ts";
import { AutoTextarea, Button, Details, Markdown } from "../components/Common.tsx";
import { Graph, type GraphNodeItem } from "../components/Graph.tsx";
import { CriteriaEditor, DependencyEditor, type DependencyOption, FieldErrors, TasksEditor } from "../components/PlanFields.tsx";
import { plural } from "../lib/format.ts";
import {
  addStory,
  allItems,
  dependencyChoices,
  errorPath,
  errorsAt,
  type ItemPath,
  removeItem,
  updateItem,
} from "../lib/plan.ts";

/** The owner's unsent edits, and the agent's version they started from. */
interface Draft {
  revision: number;
  plan: Plan;
}

const draftKey = (id: string) => `loom-plan-draft:${id}`;

function loadDraft(id: string): Draft | undefined {
  try {
    return JSON.parse(sessionStorage.getItem(draftKey(id)) ?? "null") ?? undefined;
  } catch {
    return undefined;
  }
}

export function PlanPanel({ session, proposal, onRevise }: {
  session: GroomSnapshot;
  proposal: Proposal;
  /** False when the message could not be sent. */
  onRevise: (plan: Plan, note: string) => boolean;
}) {
  const { id, project, state } = session;
  const [draft, setDraft] = useState(() => loadDraft(id));
  const [errors, setErrors] = useState<PlanError[]>([]);
  const [note, setNote] = useState("");
  const { busy, run } = useAction();
  const { data: tree } = useResource(`tree:${project}`, () => api.tree(project), (m) => m.type === "item-changed" && m.project === project);

  const locked = proposal.applied || state === "closed";
  const edited = locked ? undefined : draft;
  const plan = edited?.plan ?? proposal.plan;
  const outdated = edited !== undefined && edited.revision !== proposal.revision;
  const edit = (next: Plan) => setDraft({ revision: edited?.revision ?? proposal.revision, plan: next });

  useEffect(() => {
    if (draft && !locked) sessionStorage.setItem(draftKey(id), JSON.stringify(draft));
    else sessionStorage.removeItem(draftKey(id));
  }, [id, draft, locked]);

  // The agent's own proposals were checked before they got here; edits are checked as they are made.
  useEffect(() => {
    if (!edited) {
      setErrors([]);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      api.validatePlan(id, edited.plan).then(
        (result) => {
          if (current) setErrors(result.ok ? [] : result.errors);
        },
        () => {},
      );
    }, 400);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [id, edited]);

  const approve = (ready: boolean) =>
    run(async () => {
      const result = await api.approvePlan(id, plan, ready);
      if (result.ok) setDraft(undefined);
      else setErrors(result.errors);
    });

  const entries = allItems(plan);
  const stories = entries.filter(({ item }) => item.type === "story").length;
  const rootsAreStories = plan.items.every((item) => item.type === "story");
  const general = errors.filter((error) => !error.path.startsWith("items["));

  return (
    <section className="plan" aria-label="Proposed plan">
      <header className="plan-head">
        <h2>Plan</h2>
        <span className="muted">{plural(stories, "story", "stories")}</span>
        <span className="spacer" />
        {proposal.applied && <span className="tag done">Approved</span>}
        {edited && (
          <>
            <span className="tag">Edited</span>
            <Button kind="quiet" onClick={() => setDraft(undefined)}>
              Discard edits
            </Button>
          </>
        )}
      </header>

      <div className="plan-scroll">
        {outdated && (
          <div className="notice">
            The agent proposed a new version while you were editing. You are looking at yours.{" "}
            <Button kind="quiet" onClick={() => setDraft(undefined)}>
              Switch to the new version
            </Button>
          </div>
        )}
        {general.length > 0 && (
          <ul className="field-errors" role="alert">
            {general.map((error) => (
              <li key={error.path + error.code}>{error.message}</li>
            ))}
          </ul>
        )}
        <PlanGraph plan={plan} />
        <div className="plan-items">
          {rootsAreStories && !locked && tree && tree.epics.length > 0 && (
            <label className="plan-parent">
              Add to epic{" "}
              <select
                value={plan.parent ?? ""}
                onChange={(e) => {
                  const { parent: _parent, ...rest } = plan;
                  edit(e.target.value ? { ...rest, parent: e.target.value } : rest);
                }}
              >
                <option value="">None, standalone</option>
                {tree.epics
                  .filter(({ epic }) => epic.status !== "done" && epic.status !== "dropped")
                  .map(({ epic }) => (
                    <option key={epic.id} value={epic.id}>
                      {epic.title}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {entries.map(({ item, path }) => (
            <PlanItemEditor
              key={item.ref}
              item={item}
              path={path}
              plan={plan}
              errors={errors}
              tree={tree}
              startOpen={entries.length <= 3}
              locked={locked}
              onChange={edit}
            />
          ))}
          {!locked && (
            <Button kind="quiet" onClick={() => edit(addStory(plan))}>
              Add standalone story
            </Button>
          )}
        </div>
      </div>

      {!locked && (
        <footer className="plan-foot">
          {errors.length > 0 && <p className="error-text">{plural(errors.length, "problem")} to fix before this can be approved.</p>}
          <AutoTextarea aria-label="What should change?" placeholder="What should change? Your edits are sent along." minRows={1} value={note} onChange={setNote} />
          <div className="row">
            <Button
              disabled={state !== "idle" || (!note.trim() && !edited)}
              title={state === "idle" ? undefined : "The agent is still working"}
              onClick={() => {
                if (!onRevise(plan, note)) return;
                setNote("");
                setDraft(undefined);
              }}
            >
              Ask for changes
            </Button>
            <span className="spacer" />
            <Button disabled={busy || errors.length > 0} onClick={() => approve(false)}>
              Approve as drafts
            </Button>
            <Button kind="primary" disabled={busy || errors.length > 0} onClick={() => approve(true)}>
              Approve and mark ready
            </Button>
          </div>
        </footer>
      )}
    </section>
  );
}

function PlanGraph({ plan }: { plan: Plan }) {
  // Only what the graph shows, so that typing in a description does not redraw it.
  const shape = JSON.stringify(
    allItems(plan)
      .filter(({ item }) => item.type === "story")
      .map(({ item }): GraphNodeItem => ({ id: item.ref, title: item.title, dependsOn: item.dependsOn ?? [] })),
  );
  const items = useMemo(() => JSON.parse(shape) as GraphNodeItem[], [shape]);
  if (!items.some((item) => item.dependsOn.length > 0)) return null;
  return (
    <div className="plan-graph">
      <Graph
        items={items}
        controls={false}
        onOpen={(ref) => document.getElementById(`plan-${ref}`)?.scrollIntoView({ behavior: "smooth", block: "start" })}
      />
    </div>
  );
}

function PlanItemEditor({ item, path, plan, errors, tree, startOpen, locked, onChange }: {
  item: PlanItem;
  path: ItemPath;
  plan: Plan;
  errors: PlanError[];
  tree?: ProjectTree;
  startOpen: boolean;
  locked: boolean;
  onChange: (plan: Plan) => void;
}) {
  const [open, setOpen] = useState(startOpen || item.type === "epic" || item.title === "");
  const at = errorPath(path);
  // An epic's own problems, without those of its stories.
  const own = errorsAt(errors, at).filter((error) => !error.path.startsWith(`${at}.children`));
  const set = (patch: Partial<PlanItem>) => onChange(updateItem(plan, path, patch));
  const epic = item.type === "epic";

  const existing: DependencyOption[] = !tree
    ? []
    : epic
      ? tree.epics.map(({ epic: other }) => ({ id: other.id, title: other.title, group: "Existing epics" }))
      : [...tree.epics.flatMap(({ stories }) => stories), ...tree.stories].map((other) => ({
          id: other.id,
          title: other.title,
          group: "Existing stories",
        }));
  const options: DependencyOption[] = [
    ...dependencyChoices(plan, item).map((other) => ({ id: other.ref, title: other.title, group: "In this plan" })),
    ...existing,
  ];
  const titles = new Map([
    ...existing.map((option) => [option.id, option.title] as const),
    ...allItems(plan).map(({ item: other }) => [other.ref, other.title || "Untitled story"] as const),
  ]);

  return (
    <article id={`plan-${item.ref}`} className={`plan-item ${epic ? "epic" : ""} ${path.length === 2 ? "child" : ""}`}>
      <div className="plan-item-head">
        <button className="icon-btn" aria-expanded={open} aria-label={`Details of ${item.title || "untitled"}`} onClick={() => setOpen(!open)}>
          <span className={open ? "chevron open" : "chevron"}>›</span>
        </button>
        <AutoTextarea
          className="plan-title"
          aria-label={epic ? "Epic title" : "Story title"}
          placeholder="Title"
          minRows={1}
          readOnly={locked}
          value={item.title}
          onChange={(title) => set({ title: title.replace(/\n/g, " ") })}
        />
        {own.length > 0 && <span className="tag attention">{plural(own.length, "problem")}</span>}
        {!open && <span className="muted">{plural(item.criteria.length, "criterion", "criteria")}</span>}
        {!locked && (
          <button className="icon-btn" aria-label={`Remove ${item.title || "untitled"}`} title={epic ? "Remove the epic and its stories" : "Remove"} onClick={() => onChange(removeItem(plan, path))}>
            ×
          </button>
        )}
      </div>
      <FieldErrors errors={errors} path={`${at}.title`} />
      {open && (
        <fieldset className="plan-item-body" disabled={locked}>
          <BodyEditor value={item.body} locked={locked} onChange={(body) => set({ body })} />
          <h4>Criteria</h4>
          <CriteriaEditor value={item.criteria} onChange={(criteria) => set({ criteria })} errors={errors} path={`${at}.criteria`} />
          {!epic && (
            <Details summary={`Suggested tasks (${item.tasks?.length ?? 0})`}>
              <TasksEditor value={item.tasks ?? []} onChange={(tasks) => set({ tasks })} errors={errors} path={`${at}.tasks`} />
            </Details>
          )}
          <h4>Depends on</h4>
          <DependencyEditor
            value={item.dependsOn ?? []}
            onChange={(dependsOn) => set({ dependsOn })}
            options={options}
            titleOf={(ref) => titles.get(ref)}
          />
          <FieldErrors errors={errors} path={`${at}.dependsOn`} />
          {epic && !locked && (
            <Button kind="quiet" onClick={() => onChange(addStory(plan, path[0]))}>
              Add story to this epic
            </Button>
          )}
        </fieldset>
      )}
    </article>
  );
}

function BodyEditor({ value, locked, onChange }: { value: string; locked: boolean; onChange: (value: string) => void }) {
  const [editing, setEditing] = useState(value === "" && !locked);
  if (editing && !locked) {
    return (
      <div>
        <AutoTextarea aria-label="Description" placeholder="What to build and why (markdown)" minRows={4} value={value} onChange={onChange} />
        {value && (
          <Button kind="quiet" onClick={() => setEditing(false)}>
            Preview
          </Button>
        )}
      </div>
    );
  }
  return (
    <div>
      <Markdown text={value} />
      {!locked && (
        <Button kind="quiet" onClick={() => setEditing(true)}>
          Edit description
        </Button>
      )}
    </div>
  );
}
