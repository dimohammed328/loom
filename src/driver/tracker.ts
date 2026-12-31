/** The item a run works on: every status, criterion and note change goes through here. */
import type { Item, NeedsYou, RunHandle, Status, Store, VerdictRecord } from "../core/types.ts";
import { log } from "./progress.ts";

export type Verdict = Pick<VerdictRecord, "criterionId" | "status" | "evidence" | "by">;

export interface Tracker {
  /** The item as of the last change. */
  readonly item: Item;
  transition(to: Status, detail?: string, needsYou?: NeedsYou): Promise<void>;
  /** Record verdicts in the run and write them to the item's criteria. */
  verdicts(verdicts: Verdict[]): Promise<void>;
  note(author: string, text: string): Promise<void>;
  published(prUrl: string): Promise<void>;
  /** True when the user dropped the item in the meantime. */
  dropped(): Promise<boolean>;
}

async function record(run: RunHandle, itemId: string, verdicts: Verdict[]): Promise<void> {
  const at = new Date().toISOString();
  for (const verdict of verdicts) await run.append({ type: "verdict", at, itemId, ...verdict });
}

function judged(item: Item, verdicts: Verdict[]) {
  return item.criteria.map((criterion) => {
    const verdict = verdicts.findLast((v) => v.criterionId === criterion.id);
    return verdict ? { ...criterion, status: verdict.status, evidence: verdict.evidence } : criterion;
  });
}

export function trackItem(store: Store, run: RunHandle, initial: Item): Tracker {
  let item = initial;
  return {
    get item() {
      return item;
    },
    async transition(to, detail, needsYou) {
      item = await store.requireItem(item.id);
      // Dropping is the user's call and is never undone here.
      if (item.status === "dropped" || item.status === to) return;
      const from = item.status;
      await run.append({ type: "status", at: new Date().toISOString(), itemId: item.id, from, to, detail });
      item = await store.updateItem(item.id, { status: to, needsYou });
    },
    async verdicts(verdicts) {
      if (verdicts.length === 0) return;
      await record(run, item.id, verdicts);
      // Re-read, so that edits made during the run are kept.
      const current = await store.requireItem(item.id);
      item = await store.updateItem(item.id, { criteria: judged(current, verdicts) });
    },
    async note(author, text) {
      item = await store.addNote(item.id, author, text);
    },
    async published(prUrl) {
      item = await store.updateItem(item.id, { prUrl });
    },
    async dropped() {
      return (await store.requireItem(item.id)).status === "dropped";
    },
  };
}

/** For replays: verdicts go to the run only, and the stored item is never touched. */
export function trackCopy(run: RunHandle, original: Item): Tracker {
  let item: Item = {
    ...original,
    criteria: original.criteria.map(({ evidence: _evidence, ...criterion }) => ({ ...criterion, status: "open" })),
  };
  return {
    get item() {
      return item;
    },
    async transition(_to, detail) {
      if (detail) await log(run, detail);
    },
    async verdicts(verdicts) {
      await record(run, item.id, verdicts);
      item = { ...item, criteria: judged(item, verdicts) };
    },
    async note() {},
    async published() {},
    async dropped() {
      return false;
    },
  };
}
