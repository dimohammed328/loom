import { expect, test } from "bun:test";
import { parseTranscript } from "./transcript.ts";

const lines = (...messages: unknown[]) => messages.map((m) => JSON.stringify(m)).join("\n");

test("tool results join their call, partial stream events are left out", () => {
  const blocks = parseTranscript(
    lines(
      { type: "system", subtype: "init", model: "m1" },
      { type: "user", message: { content: "Do it" } },
      { type: "stream_event", event: {} },
      {
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "Reading." },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
            { type: "tool_use", id: "t2", name: "Bash", input: { command: "ls", timeout: 5 } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "nope" }], is_error: true },
            { type: "tool_result", tool_use_id: "t1", content: "code" },
          ],
        },
      },
      { type: "result", is_error: true, subtype: "error_max_turns" },
    ),
  );
  expect(blocks).toEqual([
    { kind: "note", text: "Session started with m1" },
    { kind: "prompt", text: "Do it" },
    { kind: "thinking", text: "hmm" },
    { kind: "text", text: "Reading." },
    { kind: "tool", name: "Read", input: "a.ts", output: "code" },
    { kind: "tool", name: "Bash", input: JSON.stringify({ command: "ls", timeout: 5 }, null, 2), output: "nope", failed: true },
    { kind: "note", text: "Ended with error_max_turns" },
  ]);
});

test("broken lines are kept as they are", () => {
  expect(parseTranscript('{"type":"assis\n\n[1]\n')).toEqual([{ kind: "raw", text: '{"type":"assis' }]);
});
