import type { NeedsYou } from "../core/types.ts";

export type StopCause =
  | { kind: "aborted" }
  /** The user dropped the item while it was being worked on. */
  | { kind: "dropped" }
  | { kind: "needs-you"; reason: NeedsYou["reason"]; detail: string };

/** Thrown to end a run early in an orderly way. Everything done so far is kept. */
export class Stop extends Error {
  constructor(readonly why: StopCause) {
    super(why.kind === "needs-you" ? why.detail : why.kind);
    this.name = "Stop";
  }
}

export const needsYou = (reason: NeedsYou["reason"], detail: string) =>
  new Stop({ kind: "needs-you", reason, detail });

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Stop({ kind: "aborted" });
}
