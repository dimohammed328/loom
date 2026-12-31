/** Human-readable output helpers. */
import type { Item, Status } from "../core/types.ts";

export const MARKERS: Record<Status, string> = {
  draft: "◌",
  ready: "○",
  running: "◐",
  "needs-you": "!",
  done: "●",
  dropped: "×",
};

/** Left-aligned columns separated by two spaces; the last column is not padded. */
export function table(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd(),
  );
}

/** Published work waiting for its pull request (or pushed branch) to be merged. */
export const inReview = (item: Item): boolean => item.status === "needs-you" && item.needsYou?.reason === "review";

export const marker = (item: Item): string => (inReview(item) ? "◎" : MARKERS[item.status]);

export const statusLabel = (item: Item): string => (inReview(item) ? "in-review" : item.status);

export const itemRow = (item: Item): string[] => [
  item.id,
  item.type,
  inReview(item) ? `${marker(item)} in-review` : item.status,
  item.title,
];

export function oneLine(text: string, max = 120): string {
  const line = text.trim().replace(/\s*\n\s*/g, " ");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function duration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}
