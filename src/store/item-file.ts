import { parse, stringify } from "yaml";
import { LoomError, STATUSES, type Item, type NeedsYou } from "../core/types.ts";

/** Drop undefined values and empty arrays, keeping key order. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)),
  ) as T;
}

/**
 * The file is frontmatter, then (for a non-empty body) a blank line, the body,
 * and one newline. parseItem removes exactly what this adds.
 */
export function serializeItem(item: Item): string {
  const needsYou = item.needsYou;
  const frontmatter = compact({
    id: item.id,
    project: item.project,
    type: item.type,
    title: item.title,
    status: item.status,
    parent: item.parent,
    depends_on: item.dependsOn,
    needs_you: needsYou && compact({ reason: needsYou.reason, detail: needsYou.detail, run_id: needsYou.runId }),
    branch: item.branch,
    pr_url: item.prUrl,
    overrides: item.overrides,
    criteria: item.criteria.map(({ id, text, kind, command, status, evidence }) =>
      compact({ id, text, kind, command, status, evidence }),
    ),
    tasks: item.tasks.map(({ title, instructions }) => compact({ title, instructions })),
    notes: item.notes.map(({ at, author, text }) => ({ at, author, text })),
    created_at: item.createdAt,
    updated_at: item.updatedAt,
  });
  const yaml = stringify(frontmatter, { lineWidth: 0, aliasDuplicateObjects: false });
  return `---\n${yaml}---\n${item.body ? `\n${item.body}\n` : ""}`;
}

/** `id` and `project` come from the file's path, which wins over the frontmatter. */
export function parseItem(source: string, id: string, project: string, path: string): Item {
  const fail = (why: string) => new LoomError("invalid", `${path}: ${why}`);
  const match = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(source);
  if (!match || match.index !== 0) throw fail("missing frontmatter");

  let data: Record<string, any>;
  try {
    data = parse(match[1] ?? "") ?? {};
  } catch (error) {
    throw fail(`bad YAML: ${(error as Error).message}`);
  }
  if (data.type !== "epic" && data.type !== "story") throw fail(`unknown type ${JSON.stringify(data.type)}`);
  if (!STATUSES.includes(data.status)) throw fail(`unknown status ${JSON.stringify(data.status)}`);

  const body = source.slice(match[0].length).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  const needs = data.needs_you;

  const optional = compact({
    parent: data.parent,
    needsYou: needs
      ? (compact({ reason: needs.reason, detail: needs.detail, runId: needs.run_id }) as NeedsYou)
      : undefined,
    branch: data.branch,
    prUrl: data.pr_url,
    overrides: data.overrides,
  });

  return {
    id,
    project,
    type: data.type,
    title: String(data.title ?? ""),
    status: data.status,
    dependsOn: data.depends_on ?? [],
    criteria: data.criteria ?? [],
    tasks: data.tasks ?? [],
    notes: data.notes ?? [],
    createdAt: String(data.created_at ?? ""),
    updatedAt: String(data.updated_at ?? ""),
    body,
    ...optional,
  };
}
