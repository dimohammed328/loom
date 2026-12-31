import type { Criterion, Item, ItemType, Plan, PlanError, Task } from "../core/types.ts";

/** A validated plan item. `dependsOn` and `parent` still hold refs or existing ids. */
export interface Draft {
  ref: string;
  type: ItemType;
  title: string;
  body: string;
  criteria: Criterion[];
  tasks: Task[];
  dependsOn: string[];
  /** Enclosing epic in this plan. */
  parentDraft?: Draft;
}

interface Dependency {
  target: string;
  path: string;
}

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Check a whole plan, collecting every error. The plan is agent-written JSON, so
 * nothing about its shape is trusted. Drafts come back in depth-first order and
 * are only meaningful when there are no errors.
 */
export function validatePlan(
  plan: Plan,
  projectExists: (name: string) => boolean,
  existing: ReadonlyMap<string, Item>,
): { errors: PlanError[]; drafts: Draft[] } {
  const errors: PlanError[] = [];
  const drafts: Draft[] = [];
  const byRef = new Map<string, Draft>();
  const dependencies = new Map<Draft, Dependency[]>();

  const report = (code: PlanError["code"], path: string, message: string) => {
    errors.push({ code, path, message });
  };

  const string = (value: unknown, path: string, allowEmpty = false): string => {
    if (value === undefined || value === null || (!allowEmpty && value === "")) {
      report("missing-field", path, `${path} is required`);
    } else if (typeof value !== "string") {
      report("invalid-type", path, `${path} must be a string`);
    } else {
      return value;
    }
    return "";
  };

  const array = (value: unknown, path: string, required = false): unknown[] => {
    if (value === undefined || value === null) {
      if (required) report("missing-field", path, `${path} is required`);
    } else if (!Array.isArray(value)) {
      report("invalid-type", path, `${path} must be an array`);
    } else {
      return value;
    }
    return [];
  };

  const object = (value: unknown, path: string): value is Obj => {
    if (isObject(value)) return true;
    report("invalid-type", path, `${path} must be an object`);
    return false;
  };

  const criterion = (value: unknown, path: string, index: number): Criterion | undefined => {
    if (!object(value, path)) return undefined;
    const text = string(value.text, `${path}.text`);
    const kind = string(value.kind, `${path}.kind`);
    if (kind && kind !== "command" && kind !== "judged") {
      report("invalid-type", `${path}.kind`, `kind must be "command" or "judged", got "${kind}"`);
    }
    const result: Criterion = { id: `c${index + 1}`, text, kind: "judged", status: "open" };
    if (kind === "command") {
      result.kind = "command";
      const command = value.command;
      if (command === undefined || command === null || (typeof command === "string" && !command.trim())) {
        report("missing-command", `${path}.command`, "a command criterion needs a command");
      } else {
        result.command = string(command, `${path}.command`);
      }
    }
    return result;
  };

  const task = (value: unknown, path: string): Task | undefined => {
    if (!object(value, path)) return undefined;
    const result: Task = { title: string(value.title, `${path}.title`) };
    if (value.instructions !== undefined && value.instructions !== null) {
      result.instructions = string(value.instructions, `${path}.instructions`, true);
    }
    return result;
  };

  const visit = (value: unknown, path: string, parentDraft?: Draft) => {
    if (!object(value, path)) return;

    const ref = string(value.ref, `${path}.ref`);
    const rawType = string(value.type, `${path}.type`);
    if (rawType && rawType !== "epic" && rawType !== "story") {
      report("invalid-type", `${path}.type`, `type must be "epic" or "story", got "${rawType}"`);
    }
    const type: ItemType = rawType === "epic" ? "epic" : "story";
    if (parentDraft && rawType === "epic") {
      report("invalid-nesting", `${path}.type`, "an epic's children must be stories");
    }

    const draft: Draft = {
      ref,
      type,
      title: string(value.title, `${path}.title`),
      body: string(value.body, `${path}.body`, true),
      criteria: array(value.criteria, `${path}.criteria`, true).flatMap(
        (c, i) => criterion(c, `${path}.criteria[${i}]`, i) ?? [],
      ),
      tasks: array(value.tasks, `${path}.tasks`).flatMap((t, i) => task(t, `${path}.tasks[${i}]`) ?? []),
      dependsOn: [],
      parentDraft,
    };
    drafts.push(draft);
    if (ref) {
      if (byRef.has(ref)) report("duplicate-ref", `${path}.ref`, `ref "${ref}" is used more than once`);
      else byRef.set(ref, draft);
    }

    dependencies.set(
      draft,
      array(value.dependsOn, `${path}.dependsOn`).flatMap((entry, i) => {
        const at = `${path}.dependsOn[${i}]`;
        const target = string(entry, at);
        return target ? [{ target, path: at }] : [];
      }),
    );

    const children = array(value.children, `${path}.children`);
    if (children.length && type !== "epic") {
      report("invalid-nesting", `${path}.children`, "only epics can have children");
    }
    children.forEach((child, i) => visit(child, `${path}.children[${i}]`, draft));
  };

  const raw: Obj = isObject(plan) ? (plan as unknown as Obj) : {};
  if (!isObject(plan)) report("invalid-type", "", "the plan must be an object");

  const project = string(raw.project, "project");
  if (project && !projectExists(project)) {
    report("unknown-project", "project", `no project named "${project}"`);
  }

  let rootsAreStories = false;
  if (raw.parent !== undefined && raw.parent !== null) {
    rootsAreStories = true;
    const parent = string(raw.parent, "parent");
    const epic = existing.get(parent);
    if (parent && (epic?.type !== "epic" || epic.project !== project)) {
      report("unknown-parent", "parent", `"${parent}" is not an epic in project "${project}"`);
    }
  }

  array(raw.items, "items", true).forEach((item, i) => {
    visit(item, `items[${i}]`);
    if (rootsAreStories && isObject(item) && item.type === "epic") {
      report("invalid-nesting", `items[${i}].type`, "an epic cannot be placed under a parent epic");
    }
  });

  for (const draft of drafts) {
    for (const { target, path } of dependencies.get(draft) ?? []) {
      let other: Draft | Item | undefined = byRef.get(target);
      if (!other) {
        const item = existing.get(target);
        if (item?.project === project) other = item;
      }
      if (!other) {
        report("unknown-ref", path, `"${target}" is neither a ref in this plan nor an item in the project`);
        continue;
      }
      if (other.type !== draft.type) {
        const article = draft.type === "epic" ? "an epic" : "a story";
        report("invalid-type", path, `${article} cannot depend on "${target}", which is of type ${other.type}`);
      }
      draft.dependsOn.push(target);
    }
  }

  // Existing items cannot depend on new ones, so every cycle lies within the plan.
  const state = new Map<Draft, "open" | "done">();
  const stack: Draft[] = [];
  const search = (draft: Draft) => {
    state.set(draft, "open");
    stack.push(draft);
    for (const { target, path } of dependencies.get(draft) ?? []) {
      const next = byRef.get(target);
      if (!next) continue;
      if (state.get(next) === "open") {
        const cycle = [...stack.slice(stack.indexOf(next)), next].map((d) => d.ref);
        report("cycle", path, `dependency cycle: ${cycle.join(" -> ")}`);
      } else if (!state.has(next)) {
        search(next);
      }
    }
    stack.pop();
    state.set(draft, "done");
  };
  for (const draft of drafts) if (!state.has(draft)) search(draft);

  return { errors, drafts };
}
