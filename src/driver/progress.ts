/**
 * What a run has achieved so far, worked out from its recorded events. Log
 * records double as durable marks, so that a killed run can be continued and a
 * retried one can pick up where the last one stopped.
 */
import type { BackendName, Note, RunEvent, RunHandle, RunRecord, WorkerReport } from "../core/types.ts";

const MARK = {
  rejectedChecks: "Not accepted, checks failed:\n",
  rejected: "Not accepted:\n",
  accepted: "Accepted: the work passed.",
  candidates: "Candidates started.",
  selected: "Candidate selected:",
  publishFailed: "Publishing failed:",
  inReview: "Published for review.",
} as const;

export interface Session {
  id: string;
  backend: BackendName;
}

export interface Rejection {
  notes: string;
  /** Only deterministic checks failed; the work was not judged. */
  checksOnly: boolean;
}

export const marks = {
  rejected: (run: RunHandle, { notes, checksOnly }: Rejection) =>
    log(run, `${checksOnly ? MARK.rejectedChecks : MARK.rejected}${notes}`),
  accepted: (run: RunHandle) => log(run, MARK.accepted),
  candidates: (run: RunHandle) => log(run, MARK.candidates),
  selected: (run: RunHandle, detail: string) => log(run, `${MARK.selected} ${detail}`),
  publishFailed: (run: RunHandle, detail: string) => log(run, `${MARK.publishFailed} ${detail}`),
  inReview: (run: RunHandle) => log(run, MARK.inReview),
};

export async function log(run: RunHandle, message: string): Promise<void> {
  await run.append({ type: "log", at: new Date().toISOString(), message });
}

export interface Progress {
  /** Worker rounds completed on the item's branch. */
  workerRounds: number;
  session?: Session;
  workerSummary?: string;
  /** Set when the latest round was checked and turned down. */
  rejection?: Rejection;
  accepted: boolean;
  publishFailed: boolean;
  /** The work was published; being handed back means waiting for review. */
  inReview: boolean;
  /** Set when the run handed the item to the user. */
  handedBack?: { at: string; detail: string };
  /** Time of the last event. */
  lastAt?: string;
}

export function readProgress(events: RunEvent[], itemId: string): Progress {
  let progress: Progress = { workerRounds: 0, accepted: false, publishFailed: false, inReview: false };
  let choosing = false;
  for (const event of events) {
    progress.lastAt = event.type === "invocation" ? event.endedAt : event.at;
    if (event.type === "invocation" && event.role === "worker" && event.ok && !choosing) {
      progress.workerRounds++;
      progress.session = event.sessionId ? { id: event.sessionId, backend: event.backend } : undefined;
      progress.workerSummary = (event.output as WorkerReport | undefined)?.summary;
      progress.rejection = undefined;
      progress.accepted = false;
    } else if (event.type === "status" && event.itemId === itemId && event.to === "needs-you") {
      progress.handedBack = { at: event.at, detail: event.detail ?? "" };
    } else if (event.type === "log") {
      const { message } = event;
      const rejected = [MARK.rejectedChecks, MARK.rejected].find((mark) => message.startsWith(mark));
      if (rejected) {
        progress.rejection = { notes: message.slice(rejected.length), checksOnly: rejected === MARK.rejectedChecks };
      } else if (message === MARK.accepted) {
        progress.accepted = true;
        progress.rejection = undefined;
      } else if (message === MARK.candidates) {
        choosing = true;
      } else if (message.startsWith(MARK.selected)) {
        // The candidates were the first round; their sessions belong to other directories.
        choosing = false;
        progress = { ...progress, workerRounds: 1, session: undefined, rejection: undefined };
      } else if (message.startsWith(MARK.publishFailed)) {
        progress.publishFailed = true;
      } else if (message === MARK.inReview) {
        progress.inReview = true;
      }
    }
  }
  return progress;
}

/** Where a run's recipe begins. */
export type Start =
  | { kind: "fresh" }
  /** Continue on the existing branch with a worker round about these notes. */
  | { kind: "fix"; notes: string; checksOnly: boolean; session?: Session }
  /** A worker round finished but was not checked. */
  | { kind: "evaluate"; session?: Session; workerSummary?: string }
  /** The work already passed; only merging or publishing is left. */
  | { kind: "land" };

export const INTERRUPTED =
  "An earlier session on this work was interrupted. The checkout and branch may hold part of the work: look at `git log` and `git status` first, keep what is right, and finish the rest.";

const userNotesAfter = (notes: Note[], since: string) =>
  notes.filter((note) => note.author === "user" && note.at > since).map((note) => note.text);

const ownersNotes = (texts: string[]) => `Notes from the owner:\n\n${texts.join("\n\n")}`;

/** What the owner asked for when sending published work back, unless a worker has already dealt with it. */
export function reviewNotes(runs: { events: RunEvent[] }[], itemId: string, notes: Note[]): string | undefined {
  for (const { events } of runs) {
    const { handedBack, inReview, workerRounds } = readProgress(events, itemId);
    if (inReview && handedBack) {
      const added = userNotesAfter(notes, handedBack.at);
      return added.length > 0 ? ownersNotes(added) : undefined;
    }
    if (workerRounds > 0) return undefined;
  }
  return undefined;
}

/** Decide where to begin from the item's runs on this branch, newest first. */
export function chooseStart(runs: { record: RunRecord; events: RunEvent[] }[], itemId: string, notes: Note[]): Start {
  for (const { record, events } of runs) {
    const progress = readProgress(events, itemId);
    const since = progress.handedBack?.at ?? progress.lastAt ?? record.startedAt;
    const added = userNotesAfter(notes, since);
    const { session, workerSummary } = progress;
    const fix = (parts: (string | undefined)[], checksOnly = false): Start => ({
      kind: "fix",
      notes: [...parts, ...(added.length > 0 ? [ownersNotes(added)] : [])]
        .filter(Boolean)
        .join("\n\n"),
      checksOnly,
      session,
    });

    if (progress.handedBack && progress.inReview) {
      const unexplained = `The owner reviewed this work and sent it back without notes. Look for review comments on ${record.prUrl ?? "the branch"} if you can reach them, and check the work against the acceptance criteria again.`;
      return fix([added.length > 0 ? "The owner reviewed this work and sent it back." : unexplained]);
    }
    if (progress.handedBack) {
      // Nothing was wrong with the work itself, so there is nothing for a worker to do.
      if (progress.accepted && progress.publishFailed && added.length === 0) return { kind: "land" };
      const { detail } = progress.handedBack;
      const findings = progress.rejection?.notes;
      return fix([detail, findings && !detail.includes(findings) ? findings : undefined]);
    }
    if (progress.rejection) return fix([progress.rejection.notes], progress.rejection.checksOnly);
    if (added.length > 0 && progress.workerRounds > 0) return fix([]);
    if (progress.accepted) return { kind: "land" };
    if (progress.workerRounds > 0) return { kind: "evaluate", session, workerSummary };
    // This run achieved nothing on the branch; the one before it says more.
  }
  return { kind: "fresh" };
}
