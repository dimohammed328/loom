import { LoomError } from "../core/types.ts";

/*
 * A minimal TOML writer whose output Bun.TOML.parse reads back exactly.
 * Bun (1.3) decodes `\t` as form feed (and `\f` as tab) and rejects `\u` escapes
 * of control characters, so tabs are written literally and other control
 * characters are refused.
 */

type Table = Record<string, unknown>;

function quote(value: string): string {
  if (/[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new LoomError("invalid", `cannot store control characters in TOML: ${JSON.stringify(value)}`);
  }
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\x08/g, "\\b");
  return `"${escaped}"`;
}

const formatKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : quote(key));

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const present = (value: unknown): boolean => value !== undefined && value !== null;

function formatValue(value: unknown): string {
  if (typeof value === "string") return quote(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(formatValue).join(", ")}]`;
  if (isTable(value)) {
    const entries = Object.entries(value).filter(([, v]) => present(v));
    return `{ ${entries.map(([k, v]) => `${formatKey(k)} = ${formatValue(v)}`).join(", ")} }`;
  }
  throw new LoomError("invalid", `cannot store ${String(value)} in TOML`);
}

const isTableArray = (value: unknown): value is Table[] =>
  Array.isArray(value) && value.length > 0 && value.every(isTable);

function writeTable(table: Table, path: string[], blocks: string[], header?: string): void {
  const entries = Object.entries(table).filter(([, v]) => present(v));
  const nested = entries.filter(([, v]) => isTable(v) || isTableArray(v));
  const lines = entries
    .filter(([, v]) => !isTable(v) && !isTableArray(v))
    .map(([k, v]) => `${formatKey(k)} = ${formatValue(v)}`);

  // A table holding only sub-tables needs no header of its own.
  if (header?.startsWith("[[") || lines.length > 0) {
    blocks.push([...(header ? [header] : []), ...lines].join("\n"));
  }

  for (const [key, value] of nested) {
    const child = [...path, formatKey(key)];
    if (isTableArray(value)) {
      for (const element of value) writeTable(element, child, blocks, `[[${child.join(".")}]]`);
    } else {
      writeTable(value as Table, child, blocks, `[${child.join(".")}]`);
    }
  }
}

export function stringifyToml(table: object): string {
  const blocks: string[] = [];
  writeTable(table as Table, [], blocks);
  return blocks.length ? `${blocks.join("\n\n")}\n` : "";
}
