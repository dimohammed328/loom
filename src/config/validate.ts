import { type BackendName, type Config, type ConfigLayer, type Effort, LoomError, ROLES } from "../core/types.ts";
import { getKey, isTable, SHAPE, type Table } from "./shape.ts";

const BACKENDS: readonly BackendName[] = ["claude", "fake"];
const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const DETAILS: readonly Config["plan"]["detail"][] = ["none", "tasks", "auto"];
const FINALIZE: readonly Config["git"]["finalize"][] = ["pr", "push", "none"];

/** Returns what is wrong with a value, or undefined when it is acceptable. */
type Rule = (value: unknown) => string | undefined;

const oneOf =
  (allowed: readonly string[]): Rule =>
  (v) =>
    typeof v === "string" && allowed.includes(v) ? undefined : `must be one of ${allowed.join(", ")}`;

const nonEmpty: Rule = (v) => (typeof v === "string" && v.trim() !== "" ? undefined : "must be a non-empty string");
const bool: Rule = (v) => (typeof v === "boolean" ? undefined : "must be true or false");
const positive: Rule = (v) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? undefined : "must be a positive number";
const positiveInt: Rule = (v) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? undefined : "must be a positive integer";
const nonNegativeInt: Rule = (v) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? undefined : "must be a non-negative integer";

const branchTemplate: Rule = (v) => {
  if (typeof v !== "string" || !(v.includes("{slug}") || v.includes("{id}"))) {
    return "must be a string containing {slug} or {id}";
  }
  return v.toLowerCase().includes("loom") ? 'must not contain "loom"' : undefined;
};

const RULES: [path: string, rule: Rule][] = [
  ...ROLES.flatMap((role): [string, Rule][] => [
    [`roles.${role}.backend`, oneOf(BACKENDS)],
    [`roles.${role}.model`, nonEmpty],
    [`roles.${role}.effort`, oneOf(EFFORTS)],
    [`roles.${role}.prompt`, nonEmpty],
    [`roles.${role}.timeoutMinutes`, positive],
  ]),
  ["run.recipe", nonEmpty],
  ["run.concurrency", positiveInt],
  ["run.maxFixRounds", nonNegativeInt],
  ["run.bestOf", positiveInt],
  ["plan.detail", oneOf(DETAILS)],
  ["git.branchTemplate", branchTemplate],
  ["git.finalize", oneOf(FINALIZE)],
  ["git.draftPr", bool],
];

/** The last layer that set `path`, or that replaced one of its parents with a non-table. */
function sourceOf(path: string[], layers: ConfigLayer[]): string | undefined {
  return layers.findLast((layer) => {
    let node: unknown = layer.values;
    for (const key of path) {
      if (!isTable(node)) return node !== undefined;
      node = getKey(node, key);
    }
    return node !== undefined;
  })?.source;
}

function fail(path: string[], problem: string, layers: ConfigLayer[] | undefined): never {
  const source = layers && sourceOf(path, layers);
  const where = source ? ` (set by ${source} config)` : "";
  throw new LoomError("config", `${path.join(".") || "config"}: ${problem}${where}`);
}

/** Every table must be present, and must hold no keys outside the Config shape. */
function checkShape(value: unknown, shape: Table, path: string[], layers: ConfigLayer[] | undefined): void {
  if (!isTable(value)) fail(path, "must be a table", layers);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(shape, key)) fail([...path, key], "unknown config key", layers);
  }
  for (const [key, expected] of Object.entries(shape)) {
    if (isTable(expected)) checkShape(getKey(value, key), expected, [...path, key], layers);
  }
}

export function validateConfig(config: Config, layers?: ConfigLayer[]): void {
  checkShape(config, SHAPE, [], layers);
  for (const [dotted, rule] of RULES) {
    const path = dotted.split(".");
    let value: unknown = config;
    for (const key of path) value = getKey(value as Table, key);
    const problem = rule(value);
    if (problem) fail(path, `${problem}, got ${JSON.stringify(value) ?? "nothing"}`, layers);
  }
}
