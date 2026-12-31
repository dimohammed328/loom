/** What happened on GitHub after a run: merged, closed, commented on, fixed by hand. */
import type { App, Item, OutcomeRecord, RunRecord } from "../core/types.ts";
import { LoomError } from "../core/types.ts";
import { exec, type ExecResult } from "./exec.ts";

/** Runs `gh` with the given arguments. */
export type GhRunner = (args: string[]) => Promise<ExecResult>;

/** `markMerged` from the driver: the item's pull request is in, so it is done. */
export type MarkMerged = (app: App, itemId: string) => Promise<Item>;

const defaultGh: GhRunner = (args) => exec(["gh", ...args]);

type NewOutcome = Omit<OutcomeRecord, "type" | "runId" | "seq">;

interface Author {
  login?: string;
  is_bot?: boolean;
  type?: string;
}

interface PrView {
  state?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  reviews?: { id?: string; author?: Author; body?: string; state?: string; submittedAt?: string }[];
  comments?: { id?: string; url?: string; author?: Author; body?: string; createdAt?: string }[];
  commits?: {
    oid: string;
    messageHeadline?: string;
    authoredDate?: string;
    committedDate?: string;
    authors?: { login?: string; name?: string }[];
  }[];
}

/** A comment on a line of the diff, from the REST API (`gh pr view` does not include these). */
interface InlineComment {
  id: number;
  user?: Author;
  body?: string;
  path?: string;
  created_at?: string;
}

/** GraphQL reports app logins without the "[bot]" suffix and without a type. */
const BOT_LOGINS = new Set([
  "github-actions",
  "dependabot",
  "renovate",
  "copilot-pull-request-reviewer",
  "codecov",
  "vercel",
  "netlify",
  "coderabbitai",
  "sonarcloud",
]);

function isHuman(author: Author | undefined): boolean {
  const login = author?.login;
  if (!login) return false;
  if (author.is_bot || author.type === "Bot") return false;
  return !login.endsWith("[bot]") && !BOT_LOGINS.has(login.toLowerCase());
}

function excerpt(text: string | undefined, max = 500): string {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

const AUTH_PROBLEM = /gh auth login|not logged in|authentication|bad credentials|HTTP 401/i;
const GONE = /could not resolve to a (pullrequest|repository)|HTTP 404/i;

/** Parsed JSON output, or undefined when the pull request no longer exists. */
async function ghJson(gh: GhRunner, args: string[]): Promise<unknown> {
  let result: ExecResult;
  try {
    result = await gh(args);
  } catch (error) {
    throw new LoomError("backend", `could not run gh: ${(error as Error).message}. Install the GitHub CLI.`);
  }
  if (result.code !== 0) {
    const why = result.stderr.trim() || `exit code ${result.code}`;
    if (result.code === 127) {
      throw new LoomError("backend", `could not run gh: ${why}. Install the GitHub CLI.`);
    }
    // gh exits 4 when a command needs authentication.
    if (result.code === 4 || AUTH_PROBLEM.test(why)) {
      throw new LoomError("backend", `gh is not authenticated (run \`gh auth login\`): ${why}`);
    }
    if (GONE.test(why)) return undefined;
    throw new LoomError("backend", `gh ${args.join(" ")} failed: ${why}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new LoomError("backend", `gh ${args.join(" ")} did not print JSON`);
  }
}

async function inlineComments(gh: GhRunner, prUrl: string): Promise<InlineComment[]> {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(prUrl);
  if (!match) return [];
  const [, host = "", owner, repo, number] = match;
  const args = ["api", `repos/${owner}/${repo}/pulls/${number}/comments?per_page=100`, "--paginate", "--slurp"];
  if (host !== "github.com") args.push("--hostname", host);
  // --slurp gives one array per page.
  return ((await ghJson(gh, args)) as InlineComment[][] | undefined)?.flat() ?? [];
}

/** Commits on the PR that came after the run's last one. */
function followUps(pr: PrView, run: RunRecord): NonNullable<PrView["commits"]> {
  const commits = pr.commits ?? [];
  const head = run.headSha;
  if (!head) return [];
  const at = commits.findIndex((commit) => commit.oid.startsWith(head));
  if (at >= 0) return commits.slice(at + 1);
  // The branch was rewritten. Author dates survive a rebase, so the run's own commits stay excluded.
  const ended = Date.parse(run.endedAt ?? "");
  return commits.filter((commit) => Date.parse(commit.authoredDate ?? commit.committedDate ?? "") > ended);
}

/**
 * Every outcome the PR currently shows. Each detail starts with a key, unique to
 * the thing observed, that is followed by a space; idempotence relies on it.
 */
function observe(pr: PrView, inline: InlineComment[], run: RunRecord, prUrl: string): NewOutcome[] {
  const now = new Date().toISOString();
  const found: NewOutcome[] = [];
  const add = (kind: OutcomeRecord["kind"], at: string | null | undefined, key: string, text: string) => {
    found.push({ kind, at: at || now, detail: `${key} ${text}`.trimEnd() });
  };

  if (pr.state === "MERGED" || pr.mergedAt) add("pr-merged", pr.mergedAt, `merged:${prUrl}`, "");
  else if (pr.state === "CLOSED") add("pr-closed", pr.closedAt, `closed:${prUrl}`, "closed without merging");

  for (const review of pr.reviews ?? []) {
    if (!isHuman(review.author) || review.state === "PENDING") continue;
    // A bodiless "commented" review only wraps inline comments, which are recorded themselves.
    if (review.state === "COMMENTED" && !review.body?.trim() && inline.length > 0) continue;
    const who = review.author?.login;
    const key = `review:${review.id ?? `${who}@${review.submittedAt}`}`;
    add("review-comment", review.submittedAt, key, `${who} ${review.state ?? ""}: ${excerpt(review.body)}`);
  }
  for (const comment of pr.comments ?? []) {
    if (!isHuman(comment.author)) continue;
    const who = comment.author?.login;
    const key = `comment:${comment.id ?? comment.url ?? `${who}@${comment.createdAt}`}`;
    add("review-comment", comment.createdAt, key, `${who}: ${excerpt(comment.body)}`);
  }
  for (const comment of inline) {
    if (!isHuman(comment.user)) continue;
    const where = comment.path ? ` on ${comment.path}` : "";
    add("review-comment", comment.created_at, `inline:${comment.id}`, `${comment.user?.login}${where}: ${excerpt(comment.body)}`);
  }
  for (const commit of followUps(pr, run)) {
    const who = commit.authors?.map((a) => a.login || a.name).join(", ") || "unknown";
    add("followup-commit", commit.committedDate, `commit:${commit.oid}`, `${who}: ${excerpt(commit.messageHeadline)}`);
  }
  return found;
}

const keyOf = (outcome: { kind: string; detail: string }) => `${outcome.kind} ${outcome.detail.split(" ", 1)[0]}`;

/** Bring the run's item in line with the PR's fate. Returns the id when the item became done. */
async function settleItem(
  app: App,
  run: RunRecord,
  pr: PrView,
  prUrl: string,
  markMerged: MarkMerged | undefined,
): Promise<string | undefined> {
  const item = run.itemId ? await app.store.getItem(run.itemId) : undefined;
  // An item that has since moved to another PR is not settled by this one.
  if (!item || (item.prUrl && item.prUrl !== prUrl)) return undefined;
  if (pr.state === "MERGED" || pr.mergedAt) {
    if (item.status !== "needs-you" || item.needsYou?.reason !== "review") return undefined;
    const mark = markMerged ?? (await import("../driver/index.ts")).markMerged;
    await mark(app, item.id);
    return item.id;
  }
  if (pr.state === "CLOSED") {
    const text = `Pull request closed without merging: ${prUrl}`;
    if (!item.notes.some((note) => note.text === text)) await app.store.addNote(item.id, "driver", text);
  }
  return undefined;
}

/**
 * Record what GitHub shows for every finished run that opened a PR. When several
 * runs share one PR, outcomes go on the latest, so an earlier run's follow-up
 * work by the driver is not mistaken for a manual fix. An item in review whose
 * PR was merged is marked done.
 */
export async function collectOutcomes(
  app: App,
  project?: string,
  deps: { gh?: GhRunner; markMerged?: MarkMerged } = {},
): Promise<{ runId: string; added: number; markedDone?: string }[]> {
  const gh = deps.gh ?? defaultGh;
  const byPr = new Map<string, RunRecord[]>();
  // Newest first.
  for (const run of await app.runlog.list({ project, kind: "run" })) {
    if (!run.prUrl) continue;
    const group = byPr.get(run.prUrl);
    if (group) group.push(run);
    else byPr.set(run.prUrl, [run]);
  }

  const results: { runId: string; added: number; markedDone?: string }[] = [];
  for (const [prUrl, runs] of byPr) {
    // A run still working on the PR would look like someone else's commits.
    if (runs.some((run) => run.outcome === "running")) continue;
    const target = runs[0]!;
    const pr = (await ghJson(gh, ["pr", "view", prUrl, "--json", "state,mergedAt,closedAt,reviews,comments,commits"])) as
      | PrView
      | undefined;
    let added = 0;
    let markedDone: string | undefined;
    if (pr) {
      const known = new Set<string>();
      for (const run of runs) {
        for (const event of (await app.runlog.get(run.id))?.events ?? []) {
          if (event.type === "outcome") known.add(keyOf(event));
        }
      }
      for (const outcome of observe(pr, await inlineComments(gh, prUrl), target, prUrl)) {
        if (known.has(keyOf(outcome))) continue;
        known.add(keyOf(outcome));
        await app.runlog.appendOutcome(target.id, outcome);
        added++;
      }
      // Independent of what was just added: an earlier pass may have recorded the merge and stopped there.
      markedDone = await settleItem(app, target, pr, prUrl, deps.markMerged);
    }
    results.push({ runId: target.id, added, ...(markedDone && { markedDone }) });
  }
  return results;
}
