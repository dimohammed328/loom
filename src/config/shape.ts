/** Helpers for walking the Config shape, which is derived from DEFAULT_CONFIG. */
import { DEFAULT_CONFIG } from "./defaults.ts";

export type Table = Record<string, unknown>;

export function isTable(value: unknown): value is Table {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Own-property assignment, so a key such as "__proto__" stays an ordinary key. */
export function setKey(table: Table, key: string, value: unknown): void {
  Object.defineProperty(table, key, { value, enumerable: true, writable: true, configurable: true });
}

export function getKey(table: Table, key: string): unknown {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export const SHAPE = DEFAULT_CONFIG as unknown as Table;
