/** Editing a proposed plan. Every function returns a new plan and leaves its input alone. */
import type { Plan, PlanError, PlanItem } from "../../../src/core/types.ts";

/** Position of an item: [root] or [epic, story]. */
export type ItemPath = readonly [number] | readonly [number, number];

/** The path prefix the store uses for this item in its errors. */
export const errorPath = ([root, child]: ItemPath): string =>
  child === undefined ? `items[${root}]` : `items[${root}].children[${child}]`;

/** An error's text without the path it starts with, for showing it next to the field. */
export function errorText({ path, message }: PlanError): string {
  const field = path.split(".").at(-1)!;
  const name = field.startsWith("items[") ? "this item" : field;
  const text = path && message.startsWith(`${path} `) ? name + message.slice(path.length) : message;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Errors at a path or anywhere below it. */
export const errorsAt = (errors: PlanError[], path: string): PlanError[] =>
  errors.filter((e) => e.path === path || e.path.startsWith(`${path}.`) || e.path.startsWith(`${path}[`));

export function allItems(plan: Plan): { item: PlanItem; path: ItemPath }[] {
  return plan.items.flatMap((item, i) => [
    { item, path: [i] as const },
    ...(item.children ?? []).map((child, j) => ({ item: child, path: [i, j] as const })),
  ]);
}

const mapAt = <T>(list: readonly T[], index: number, change: (value: T) => T): T[] =>
  list.map((value, i) => (i === index ? change(value) : value));

export function updateItem(plan: Plan, [root, child]: ItemPath, patch: Partial<PlanItem>): Plan {
  return {
    ...plan,
    items: mapAt(plan.items, root, (item) =>
      child === undefined
        ? { ...item, ...patch }
        : { ...item, children: mapAt(item.children ?? [], child, (story) => ({ ...story, ...patch })) },
    ),
  };
}

function freshRef(plan: Plan): string {
  const taken = new Set(allItems(plan).map(({ item }) => item.ref));
  let n = taken.size + 1;
  while (taken.has(`story-${n}`)) n++;
  return `story-${n}`;
}

/** Add an empty story to an epic, or to the plan itself. */
export function addStory(plan: Plan, epic?: number): Plan {
  const story: PlanItem = {
    ref: freshRef(plan),
    type: "story",
    title: "",
    body: "",
    criteria: [{ text: "", kind: "judged" }],
  };
  if (epic === undefined) return { ...plan, items: [...plan.items, story] };
  return {
    ...plan,
    items: mapAt(plan.items, epic, (item) => ({ ...item, children: [...(item.children ?? []), story] })),
  };
}

/** Remove an item (an epic takes its stories along) and every dependency on what was removed. */
export function removeItem(plan: Plan, [root, child]: ItemPath): Plan {
  const target = child === undefined ? plan.items[root] : plan.items[root]?.children?.[child];
  if (!target) return plan;
  const gone = new Set([target.ref, ...(target.children ?? []).map((story) => story.ref)]);
  const clean = (item: PlanItem): PlanItem => ({
    ...item,
    ...(item.dependsOn && { dependsOn: item.dependsOn.filter((ref) => !gone.has(ref)) }),
    ...(item.children && { children: item.children.filter((story) => !gone.has(story.ref)).map(clean) }),
  });
  return { ...plan, items: plan.items.filter((item) => !gone.has(item.ref)).map(clean) };
}

/** Items of the plan that `item` may depend on: same type, not itself, and not already depending on it. */
export function dependencyChoices(plan: Plan, item: PlanItem): PlanItem[] {
  const items = allItems(plan).map((entry) => entry.item);
  const byRef = new Map(items.map((other) => [other.ref, other]));
  const reaches = (from: PlanItem, seen = new Set<string>()): boolean => {
    if (from.ref === item.ref) return true;
    if (seen.has(from.ref)) return false;
    seen.add(from.ref);
    return (from.dependsOn ?? []).some((ref) => {
      const next = byRef.get(ref);
      return next !== undefined && reaches(next, seen);
    });
  };
  return items.filter((other) => other.type === item.type && !reaches(other));
}
