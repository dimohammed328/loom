/**
 * Text the driver produces: prompt variables, branch names, subjects, PR bodies.
 * It is built from titles and bodies only; neither agents nor the repository see item ids.
 */
import type { Check, Config, Criterion, Item, Task } from "../core/types.ts";
import { slugify } from "../store/index.ts";
import type { CheckResult } from "./checks.ts";

const NONE = "(none)";

/** A title as the one-line subject of a commit or pull request. */
export const subject = (title: string) => title.replace(/\s+/g, " ").trim();

export function branchName(config: Config, item: Item): string {
  return config.git.branchTemplate.replaceAll("{slug}", slugify(item.title)).replaceAll("{id}", item.id);
}

const orNone = (lines: string[]) => (lines.length > 0 ? lines.join("\n") : NONE);
export const textOrNone = (text: string) => text.trim() || NONE;

export function renderCriteria(criteria: Criterion[], opts: { status?: boolean } = {}): string {
  return orNone(
    criteria.map((c) => {
      const status = opts.status ? ` [${c.status}]` : "";
      return `- ${c.id}${status}: ${c.text}${c.kind === "command" ? ` (command: \`${c.command}\`)` : ""}`;
    }),
  );
}

export function renderChecks(checks: Check[]): string {
  return orNone(checks.map((check) => `- ${check.name}: \`${check.command}\``));
}

export function renderTasks(tasks: Task[]): string {
  return orNone(
    tasks.map((task, i) => {
      const instructions = task.instructions?.trim();
      return `${i + 1}. ${task.title}${instructions ? `\n   ${instructions.replaceAll("\n", "\n   ")}` : ""}`;
    }),
  );
}

export function renderEpic(epic: Item | undefined): string {
  return epic ? `### ${epic.title}\n\n${epic.body.trim()}`.trimEnd() : NONE;
}

export function renderFailedCheck(check: CheckResult, criterion?: Criterion): string {
  const what = criterion ? `Criterion ${criterion.id} is not met: ${criterion.text}` : `Check "${check.name}" failed.`;
  const tail = check.outputTail.trim();
  return [
    `- ${what}`,
    `  \`${check.command}\` exited with ${check.exitCode}.`,
    ...(tail ? ["  Output (end):", "", "  ~~~", ...tail.split("\n").map((line) => `  ${line}`), "  ~~~"] : []),
  ].join("\n");
}

export function pullRequestBody(item: Item, stories: Item[]): string {
  const sections = [item.body.trim()];
  if (stories.length > 0) {
    sections.push(`## Stories\n\n${stories.map((story) => `- ${subject(story.title)}`).join("\n")}`);
  }
  if (item.criteria.length > 0) {
    const lines = item.criteria.map((c) => `- [${c.status === "met" ? "x" : " "}] ${c.text}`);
    sections.push(`## Acceptance criteria\n\n${lines.join("\n")}`);
  }
  return sections.filter(Boolean).join("\n\n");
}

/** Overrides as `a.b=c` pairs, the way they are typed on the command line. */
export function overridesLabel(overrides: object | undefined): string | undefined {
  const pairs: string[] = [];
  const walk = (value: object, prefix: string) => {
    for (const [key, child] of Object.entries(value)) {
      if (child !== null && typeof child === "object") walk(child, `${prefix}${key}.`);
      else if (child !== undefined) pairs.push(`${prefix}${key}=${child}`);
    }
  };
  walk(overrides ?? {}, "");
  return pairs.join(" ") || undefined;
}
