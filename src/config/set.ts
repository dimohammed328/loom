import { type Config, type DeepPartial, LoomError } from "../core/types.ts";
import { getKey, isTable, SHAPE, setKey, type Table } from "./shape.ts";

/** Coerce a command-line string to the type of the setting it targets. */
function coerce(raw: string, fallback: unknown, path: string): string | number | boolean {
  if (typeof fallback === "number") {
    const value = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(value)) {
      throw new LoomError("config", `${path}: expected a number, got "${raw}"`);
    }
    return value;
  }
  if (typeof fallback === "boolean") {
    if (raw !== "true" && raw !== "false") {
      throw new LoomError("config", `${path}: expected true or false, got "${raw}"`);
    }
    return raw === "true";
  }
  return raw;
}

/** Turn `--set path=value` pairs into config overrides. Later pairs win. */
export function parseSet(pairs: string[]): DeepPartial<Config> {
  const out: Table = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 0) throw new LoomError("config", `--set expects key=value, got "${pair}"`);
    const path = pair.slice(0, eq);
    const keys = path.split(".");
    const leaf = keys.pop()!;

    let shape: Table = SHAPE;
    let target = out;
    for (const key of keys) {
      const next = getKey(shape, key);
      if (!isTable(next)) throw new LoomError("config", `unknown config key "${path}"`);
      shape = next;
      if (!isTable(getKey(target, key))) setKey(target, key, {});
      target = target[key] as Table;
    }

    const fallback = getKey(shape, leaf);
    if (fallback === undefined) throw new LoomError("config", `unknown config key "${path}"`);
    if (isTable(fallback)) {
      throw new LoomError("config", `"${path}" is a group of settings, not a single value`);
    }
    setKey(target, leaf, coerce(pair.slice(eq + 1), fallback, path));
  }
  return out as DeepPartial<Config>;
}
