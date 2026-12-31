/** Applying live updates to a grooming session. */
import type { Question } from "../../../src/core/types.ts";
import type { GroomEntry, GroomSnapshot, GroomUpdate } from "../../../src/server/protocol.ts";

export function applyUpdate(session: GroomSnapshot, update: GroomUpdate): GroomSnapshot {
  switch (update.op) {
    case "session":
      return { ...session, ...update.summary, proposal: update.proposal };
    case "delta":
      return {
        ...session,
        entries: session.entries.map((entry) =>
          entry.id === update.entryId && entry.kind === "assistant"
            ? { ...entry, text: entry.text + update.text }
            : entry,
        ),
      };
    case "entry": {
      const known = session.entries.some((entry) => entry.id === update.entry.id);
      const entries: GroomEntry[] = known
        ? session.entries.map((entry) => (entry.id === update.entry.id ? update.entry : entry))
        : [...session.entries, update.entry];
      return { ...session, entries };
    }
  }
}

/** What the owner picked and typed for one question. */
export interface Choice {
  picked: string[];
  other: string;
}

/** One answer per question, or undefined while a question is unanswered. */
export function toAnswers(questions: Question[], choices: Record<string, Choice>): Record<string, string> | undefined {
  const answers: Record<string, string> = {};
  for (const { id } of questions) {
    const { picked = [], other = "" } = choices[id] ?? {};
    const answer = [...picked, other.trim()].filter(Boolean).join(", ");
    if (!answer) return undefined;
    answers[id] = answer;
  }
  return answers;
}
