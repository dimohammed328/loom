/** Checking what the browser sends before it reaches the store, which trusts its callers. */
import { mergeConfig } from "../config/index.ts";
import {
  type Check,
  type Config,
  type ConfigLayer,
  type Criterion,
  type DeepPartial,
  type Item,
  type ItemPatch,
  LoomError,
  type Task,
} from "../core/types.ts";
import type { Body } from "./http.ts";

const invalid = (message: string): LoomError => new LoomError("invalid", message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw invalid(`${name} must be a string`);
  return value;
}

export function requiredText(value: unknown, name: string): string {
  const result = text(value ?? "", name);
  if (!result.trim()) throw invalid(`${name} is required`);
  return result;
}

export const optionalText = (value: unknown, name: string): string | undefined =>
  value === undefined || value === null || value === "" ? undefined : text(value, name);

function list(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  return value;
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`${name} must be an object`);
  return value;
}

/** Check overrides against the config rules by merging them over the layers they would sit on. */
export function overrides(value: unknown, below: ConfigLayer[], source: string): DeepPartial<Config> | undefined {
  if (value === undefined || value === null) return undefined;
  const values = record(value, "overrides") as DeepPartial<Config>;
  mergeConfig([...below, { source, values }]);
  return values;
}

export function checks(value: unknown): Check[] {
  const names = new Set<string>();
  return list(value, "checks").map((entry, i) => {
    const check = record(entry, `checks[${i}]`);
    const name = requiredText(check.name, `checks[${i}].name`);
    if (names.has(name)) throw invalid(`there are two checks named "${name}"`);
    names.add(name);
    const seconds = check.timeoutSeconds;
    if (seconds !== undefined && !(typeof seconds === "number" && seconds > 0)) {
      throw invalid(`checks[${i}].timeoutSeconds must be a positive number`);
    }
    return {
      name,
      command: requiredText(check.command, `checks[${i}].command`),
      ...(seconds !== undefined && { timeoutSeconds: seconds }),
    };
  });
}

/** Unchanged criteria keep their verdict; changed ones are open again; new ones get the next free id. */
export function criteria(value: unknown, current: Criterion[]): Criterion[] {
  const byId = new Map(current.map((criterion) => [criterion.id, criterion]));
  const used = new Set<string>();
  let last = Math.max(0, ...current.map((criterion) => Number(/^c(\d+)$/.exec(criterion.id)?.[1] ?? 0)));
  return list(value, "criteria").map((entry, i) => {
    const input = record(entry, `criteria[${i}]`);
    const { kind } = input;
    if (kind !== "command" && kind !== "judged") throw invalid(`criteria[${i}].kind must be "command" or "judged"`);
    const known = byId.get(String(input.id ?? ""));
    const existing = known && !used.has(known.id) ? known : undefined;
    const result: Criterion = {
      id: existing?.id ?? `c${++last}`,
      text: requiredText(input.text, `criteria[${i}].text`),
      kind,
      ...(kind === "command" && { command: requiredText(input.command, `criteria[${i}].command`) }),
      status: "open",
    };
    used.add(result.id);
    const same = existing?.text === result.text && existing.kind === kind && existing.command === result.command;
    return same ? existing : result;
  });
}

function tasks(value: unknown): Task[] {
  return list(value, "tasks").map((entry, i) => {
    const task = record(entry, `tasks[${i}]`);
    const instructions = optionalText(task.instructions, `tasks[${i}].instructions`);
    return { title: requiredText(task.title, `tasks[${i}].title`), ...(instructions && { instructions }) };
  });
}

const EDITABLE = ["title", "body", "criteria", "tasks", "dependsOn", "overrides"] as const;

export function itemPatch(body: Body, item: Item, configBelow: ConfigLayer[]): ItemPatch {
  const fields = Object.keys(body);
  const unknown = fields.filter((field) => !(EDITABLE as readonly string[]).includes(field));
  if (unknown.length) throw invalid(`cannot edit: ${unknown.join(", ")}`);
  // Settings may also change while an item waits on the owner, so a retry can use another model.
  const settingsOnly = fields.every((field) => field === "overrides");
  const allowed = ["draft", "ready", ...(settingsOnly ? ["needs-you"] : [])];
  if (!allowed.includes(item.status)) throw new LoomError("conflict", `this item is ${item.status} and cannot be edited`);

  const patch: ItemPatch = {};
  if (body.title !== undefined) patch.title = requiredText(body.title, "title");
  if (body.body !== undefined) patch.body = text(body.body, "body");
  if (body.criteria !== undefined) patch.criteria = criteria(body.criteria, item.criteria);
  if (body.tasks !== undefined) patch.tasks = tasks(body.tasks);
  if (body.dependsOn !== undefined) patch.dependsOn = list(body.dependsOn, "dependsOn").map((id) => text(id, "dependsOn"));
  if (body.overrides !== undefined) {
    const values = overrides(body.overrides, configBelow, "item");
    if (values && Object.keys(values).length) patch.overrides = values;
    else patch.clear = ["overrides"];
  }
  return patch;
}
