/** Read a raw transcript (one backend message per line) into blocks a person can follow. */

export type TranscriptBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "prompt"; text: string }
  | { kind: "tool"; name: string; input: string; output?: string; failed?: boolean }
  | { kind: "note"; text: string }
  /** A line that is not JSON. */
  | { kind: "raw"; text: string };

type Obj = Record<string, unknown>;
type ToolBlock = Extract<TranscriptBlock, { kind: "tool" }>;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const pretty = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
};

/** Content blocks → text, for tool results and prompts. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return pretty(content);
  return content
    .map((part) => (isObj(part) && part.type === "text" ? str(part.text) : isObj(part) ? `[${str(part.type)}]` : pretty(part)))
    .join("\n");
}

/** The one input that says the most, for tools whose input is mostly that. */
function toolInput(input: unknown): string {
  if (!isObj(input)) return pretty(input);
  const keys = Object.keys(input).filter((key) => key !== "description");
  const main = ["command", "file_path", "pattern", "query", "path"].find((key) => key in input);
  return main && keys.length === 1 ? str(input[main]) : pretty(input);
}

export function parseTranscript(source: string): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  const tools = new Map<string, ToolBlock>();

  const chatMessage = (message: Obj): void => {
    const inner = isObj(message.message) ? message.message : {};
    const content = typeof inner.content === "string" ? [{ type: "text", text: inner.content }] : inner.content;
    for (const part of Array.isArray(content) ? content.filter(isObj) : []) {
      if (part.type === "text" && str(part.text).trim()) {
        blocks.push({ kind: message.type === "user" ? "prompt" : "text", text: str(part.text) });
      } else if (part.type === "thinking" && str(part.thinking).trim()) {
        blocks.push({ kind: "thinking", text: str(part.thinking) });
      } else if (part.type === "tool_use") {
        const tool: ToolBlock = { kind: "tool", name: str(part.name), input: toolInput(part.input) };
        tools.set(str(part.id), tool);
        blocks.push(tool);
      } else if (part.type === "tool_result") {
        const tool = tools.get(str(part.tool_use_id));
        const output = contentText(part.content);
        if (tool) Object.assign(tool, { output, ...(part.is_error === true && { failed: true }) });
        else blocks.push({ kind: "tool", name: "result", input: "", output });
      }
    }
  };

  const other = (message: Obj): void => {
    const type = str(message.type);
    switch (type) {
      case "system":
        if (message.subtype === "init") blocks.push({ kind: "note", text: `Session started with ${str(message.model)}` });
        break;
      case "result":
        if (message.is_error === true) blocks.push({ kind: "note", text: `Ended with ${str(message.subtype) || "an error"}` });
        break;
      case "fake.tool":
        blocks.push({ kind: "tool", name: str(message.name), input: pretty(message.args), output: pretty(message.result) });
        break;
    }
  };

  for (const line of source.split("\n")) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      blocks.push({ kind: "raw", text: line });
      continue;
    }
    if (!isObj(message)) continue;
    if (message.type === "assistant" || message.type === "user") chatMessage(message);
    else other(message);
  }
  return blocks;
}
