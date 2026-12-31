import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Config, type DeepPartial, LoomError } from "../core/types.ts";
import { getKey, isTable, SHAPE, type Table } from "./shape.ts";

/** "max_fix_rounds" → "maxFixRounds", for suggesting the right spelling. */
function toCamel(key: string): string {
  return key.replace(/_([a-z])/g, (_match, c: string) => c.toUpperCase());
}

function check(table: Table, shape: Table, path: string, source: string): void {
  for (const [key, value] of Object.entries(table)) {
    const keyPath = path ? `${path}.${key}` : key;
    if (!Object.hasOwn(shape, key)) {
      const camel = toCamel(key);
      const hint = camel !== key && Object.hasOwn(shape, camel) ? ` (did you mean ${camel}?)` : "";
      throw new LoomError("config", `${source}: unknown config key "${keyPath}"${hint}`);
    }
    const expected = getKey(shape, key);
    // Leaf values are checked by validateConfig once the layers are merged.
    if (!isTable(expected)) continue;
    if (!isTable(value)) {
      throw new LoomError("config", `${source}: "${keyPath}" must be a table`);
    }
    check(value, expected, keyPath, source);
  }
}

/** Check that every key path in a TOML table exists in the Config shape, and return it as overrides. */
export function fromToml(table: Record<string, unknown>, source: string): DeepPartial<Config> {
  if (!isTable(table)) throw new LoomError("config", `${source}: config must be a table`);
  check(table, SHAPE, "", source);
  return table as DeepPartial<Config>;
}

/** Read `<root>/config.toml`; a missing file means no overrides. */
export async function loadUserConfig(root: string): Promise<DeepPartial<Config>> {
  const file = join(root, "config.toml");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new LoomError("config", `${file}: cannot read: ${(err as Error).message}`);
  }
  let table: unknown;
  try {
    table = Bun.TOML.parse(text);
  } catch (err) {
    throw new LoomError("config", `${file}: invalid TOML: ${(err as Error).message}`);
  }
  return fromToml(table as Table, file);
}
