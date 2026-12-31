import type { Config, ConfigLayer } from "../core/types.ts";
import { getKey, isTable, setKey, type Table } from "./shape.ts";
import { validateConfig } from "./validate.ts";

/** Merge `values` into `target`, copying tables so no layer is ever aliased or mutated. */
function mergeInto(target: Table, values: Table): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (!isTable(value)) {
      setKey(target, key, value);
      continue;
    }
    const existing = getKey(target, key);
    const child: Table = isTable(existing) ? existing : {};
    mergeInto(child, value);
    setKey(target, key, child);
  }
}

/** Deep-merge layers in order (later wins) and validate the result. */
export function mergeConfig(layers: ConfigLayer[]): Config {
  const merged: Table = {};
  for (const layer of layers) {
    if (!isTable(layer.values)) continue;
    mergeInto(merged, layer.values);
  }
  const config = merged as unknown as Config;
  validateConfig(config, layers);
  return config;
}
