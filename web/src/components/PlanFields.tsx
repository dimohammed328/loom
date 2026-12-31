/** Editors for the parts items and proposed plans have in common. */
import type { CriterionKind, PlanError, Task } from "../../../src/core/types.ts";
import { errorsAt, errorText } from "../lib/plan.ts";
import { AutoTextarea, Button } from "./Common.tsx";

export interface EditableCriterion {
  id?: string;
  text: string;
  kind: CriterionKind;
  command?: string;
}

const without = <T,>(list: T[], index: number): T[] => list.filter((_, i) => i !== index);
const replace = <T,>(list: T[], index: number, value: T): T[] => list.map((old, i) => (i === index ? value : old));

export function FieldErrors({ errors, path }: { errors: PlanError[]; path: string }) {
  const found = errorsAt(errors, path);
  return found.length ? (
    <ul className="field-errors" role="alert">
      {found.map((error) => (
        <li key={error.path + error.code}>{errorText(error)}</li>
      ))}
    </ul>
  ) : null;
}

export function CriteriaEditor({ value, onChange, errors = [], path = "criteria" }: {
  value: EditableCriterion[];
  onChange: (value: EditableCriterion[]) => void;
  errors?: PlanError[];
  path?: string;
}) {
  return (
    <div className="edit-list">
      {value.map((criterion, i) => {
        const set = (patch: Partial<EditableCriterion>) => onChange(replace(value, i, { ...criterion, ...patch }));
        return (
          <div key={i} className="edit-row">
            <div className="edit-row-main">
              <AutoTextarea
                aria-label={`Criterion ${i + 1}`}
                placeholder="What must be true when this is done"
                minRows={1}
                value={criterion.text}
                onChange={(text) => set({ text })}
              />
              {criterion.kind === "command" && (
                <input
                  className="mono"
                  aria-label={`Command for criterion ${i + 1}`}
                  placeholder="Command that exits 0"
                  value={criterion.command ?? ""}
                  onChange={(e) => set({ command: e.target.value })}
                />
              )}
              <FieldErrors errors={errors} path={`${path}[${i}]`} />
            </div>
            <select
              aria-label={`How criterion ${i + 1} is checked`}
              value={criterion.kind}
              onChange={(e) => set({ kind: e.target.value as CriterionKind })}
            >
              <option value="judged">Judged</option>
              <option value="command">Command</option>
            </select>
            <button className="icon-btn" aria-label={`Remove criterion ${i + 1}`} onClick={() => onChange(without(value, i))}>
              ×
            </button>
          </div>
        );
      })}
      <Button kind="quiet" onClick={() => onChange([...value, { text: "", kind: "judged" }])}>
        Add criterion
      </Button>
    </div>
  );
}

export function TasksEditor({ value, onChange, errors = [], path = "tasks" }: {
  value: Task[];
  onChange: (value: Task[]) => void;
  errors?: PlanError[];
  path?: string;
}) {
  return (
    <div className="edit-list">
      {value.map((task, i) => {
        const set = (patch: Partial<Task>) => onChange(replace(value, i, { ...task, ...patch }));
        return (
          <div key={i} className="edit-row">
            <span className="edit-row-n">{i + 1}</span>
            <div className="edit-row-main">
              <input aria-label={`Task ${i + 1}`} placeholder="Step" value={task.title} onChange={(e) => set({ title: e.target.value })} />
              <AutoTextarea
                aria-label={`Instructions for task ${i + 1}`}
                placeholder="Guidance for the worker (optional)"
                minRows={1}
                value={task.instructions ?? ""}
                onChange={(instructions) => set({ instructions })}
              />
              <FieldErrors errors={errors} path={`${path}[${i}]`} />
            </div>
            <button className="icon-btn" aria-label={`Remove task ${i + 1}`} onClick={() => onChange(without(value, i))}>
              ×
            </button>
          </div>
        );
      })}
      <Button kind="quiet" onClick={() => onChange([...value, { title: "" }])}>
        Add task
      </Button>
    </div>
  );
}

export interface DependencyOption {
  id: string;
  title: string;
  /** Heading in the picker. */
  group: string;
}

export function DependencyEditor({ value, onChange, options, titleOf }: {
  value: string[];
  onChange: (value: string[]) => void;
  /** What can still be added. */
  options: DependencyOption[];
  titleOf: (id: string) => string | undefined;
}) {
  const free = options.filter((option) => !value.includes(option.id));
  const groups = [...new Set(free.map((option) => option.group))];
  return (
    <div className="chips">
      {value.map((id) => (
        <span key={id} className="chip">
          {titleOf(id) || id}
          <button className="icon-btn" aria-label={`Remove dependency on ${titleOf(id) || id}`} onClick={() => onChange(value.filter((v) => v !== id))}>
            ×
          </button>
        </span>
      ))}
      {free.length > 0 ? (
        <select aria-label="Add a dependency" value="" onChange={(e) => onChange([...value, e.target.value])}>
          <option value="">Add dependency…</option>
          {groups.map((group) => (
            <optgroup key={group} label={group}>
              {free
                .filter((option) => option.group === group)
                .map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.title || option.id}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      ) : (
        value.length === 0 && <span className="muted">Nothing to depend on</span>
      )}
    </div>
  );
}
