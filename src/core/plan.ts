import type { Plan, PlanCriterion, PlanItem, Task } from "./types.ts";

/**
 * Convert the strict plan form agents produce (see PLAN_SCHEMA: every key
 * present, empty strings/arrays standing in for "absent") into the loose
 * `Plan` shape `Store.apply` validates. Unknown shapes pass through
 * untouched so `apply` can report them as errors.
 */
export function normalizePlan(input: unknown): Plan {
  if (!isRecord(input)) return input as Plan;
  const plan: Record<string, unknown> = { ...input };
  if (plan.parent === "" || plan.parent === null) delete plan.parent;
  if (Array.isArray(plan.items)) plan.items = plan.items.map(normalizeItem);
  return plan as unknown as Plan;
}

function normalizeItem(input: unknown): PlanItem {
  if (!isRecord(input)) return input as PlanItem;
  const item: Record<string, unknown> = { ...input };
  if (Array.isArray(item.criteria)) item.criteria = item.criteria.map(normalizeCriterion);
  if (Array.isArray(item.tasks)) {
    const tasks = item.tasks.map(normalizeTask);
    if (tasks.length === 0) delete item.tasks;
    else item.tasks = tasks;
  }
  if (Array.isArray(item.dependsOn) && item.dependsOn.length === 0) delete item.dependsOn;
  if (Array.isArray(item.children)) {
    if (item.children.length === 0) delete item.children;
    else item.children = item.children.map(normalizeItem);
  }
  return item as unknown as PlanItem;
}

function normalizeCriterion(input: unknown): PlanCriterion {
  if (!isRecord(input)) return input as PlanCriterion;
  const criterion: Record<string, unknown> = { ...input };
  if (criterion.command === "" || criterion.command === null) delete criterion.command;
  return criterion as unknown as PlanCriterion;
}

function normalizeTask(input: unknown): Task {
  if (!isRecord(input)) return input as Task;
  const task: Record<string, unknown> = { ...input };
  if (task.instructions === "" || task.instructions === null) delete task.instructions;
  return task as unknown as Task;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
