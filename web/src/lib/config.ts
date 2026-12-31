/** Reading and editing config overrides by dotted path, and finding which layer a value comes from. */
import type { ConfigLayer } from "../../../src/core/types.ts";
import type { Overrides } from "../api/client.ts";

type Table = Record<string, unknown>;
export type Setting = string | number | boolean;

const isTable = (value: unknown): value is Table => typeof value === "object" && value !== null && !Array.isArray(value);

export function getPath(values: unknown, path: string): Setting | undefined {
  let node: unknown = values;
  for (const key of path.split(".")) node = isTable(node) ? node[key] : undefined;
  return node as Setting | undefined;
}

/** Set a value, or remove it (and any table that leaves empty) when `value` is undefined. */
export function setPath(values: Overrides, path: string, value: Setting | undefined): Overrides {
  const change = (node: unknown, keys: string[]): Table => {
    const [key, ...rest] = keys as [string, ...string[]];
    const next: Table = isTable(node) ? { ...node } : {};
    const child = rest.length ? change(next[key], rest) : value;
    if (child === undefined || (isTable(child) && Object.keys(child).length === 0)) delete next[key];
    else next[key] = child;
    return next;
  };
  return change(values, path.split(".")) as Overrides;
}

/** The last layer that sets the path. */
export const sourceOf = (layers: ConfigLayer[], path: string): ConfigLayer | undefined =>
  layers.findLast((layer) => getPath(layer.values, path) !== undefined);

/** The value the path has without the layer being edited. */
export function inherited(layers: ConfigLayer[], editing: string, path: string): { value?: Setting; source: string } {
  const layer = sourceOf(layers.filter((l) => l.source !== editing), path);
  return { value: layer && getPath(layer.values, path), source: layer?.source ?? "defaults" };
}
