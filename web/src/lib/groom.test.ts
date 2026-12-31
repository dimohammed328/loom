import { expect, test } from "bun:test";
import type { GroomSnapshot } from "../../../src/server/protocol.ts";
import { applyUpdate, toAnswers } from "./groom.ts";

const session: GroomSnapshot = {
  id: "g", project: "demo", title: "t", state: "working", createdAt: "", updatedAt: "", hasProposal: false,
  entries: [{ id: "e1", at: "", kind: "assistant", text: "Hel", streaming: true }],
};

test("applyUpdate", () => {
  const streamed = applyUpdate(session, { op: "delta", entryId: "e1", text: "lo" });
  expect(streamed.entries).toMatchObject([{ text: "Hello" }]);
  const replaced = applyUpdate(streamed, { op: "entry", entry: { id: "e1", at: "", kind: "assistant", text: "Hello!" } });
  expect(replaced.entries).toEqual([{ id: "e1", at: "", kind: "assistant", text: "Hello!" }]);
  const added = applyUpdate(replaced, { op: "entry", entry: { id: "e2", at: "", kind: "user", text: "Hi" } });
  expect(added.entries).toHaveLength(2);
  const { entries: _entries, ...summary } = session;
  expect(applyUpdate(added, { op: "session", summary: { ...summary, state: "idle" } })).toMatchObject({
    state: "idle",
    entries: added.entries,
  });
});

test("toAnswers needs an answer to every question", () => {
  const questions = [{ id: "q1", question: "?" }, { id: "q2", question: "?", multiSelect: true }];
  expect(toAnswers(questions, { q1: { picked: ["A"], other: "" } })).toBeUndefined();
  expect(toAnswers(questions, { q1: { picked: [], other: " own " }, q2: { picked: ["A", "B"], other: "c" } })).toEqual({
    q1: "own",
    q2: "A, B, c",
  });
});
