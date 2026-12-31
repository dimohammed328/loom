import { useMemo, useState } from "react";
import { api } from "../api/client.ts";
import { useResource } from "../api/hooks.ts";
import { parseTranscript, type TranscriptBlock } from "../lib/transcript.ts";
import { Button, Details, Markdown, Pending } from "./Common.tsx";

/** Blocks shown at first; long sessions have thousands. */
const PAGE = 200;

export function Transcript({ runId, invocationId }: { runId: string; invocationId: string }) {
  const { data, error } = useResource(`transcript:${runId}/${invocationId}`, () => api.transcript(runId, invocationId));
  const [raw, setRaw] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const blocks = useMemo(() => parseTranscript(data ?? ""), [data]);
  if (data === undefined) return <Pending error={error} what="the transcript" />;
  return (
    <div className="transcript">
      <label className="check">
        <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} /> Raw
      </label>
      {raw ? (
        <pre className="output">{data}</pre>
      ) : (
        <>
          {blocks.slice(0, limit).map((block, i) => (
            <Block key={i} block={block} />
          ))}
          {blocks.length === 0 && <p className="muted">Nothing readable here; see the raw transcript.</p>}
          {blocks.length > limit && (
            <Button kind="quiet" onClick={() => setLimit(limit + PAGE)}>
              Show more ({blocks.length - limit} left)
            </Button>
          )}
        </>
      )}
    </div>
  );
}

const firstLine = (text: string): string => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
};

function Block({ block }: { block: TranscriptBlock }) {
  switch (block.kind) {
    case "text":
      return <Markdown text={block.text} />;
    case "thinking":
      return (
        <Details summary={<span className="muted">Thinking</span>}>
          <Markdown text={block.text} />
        </Details>
      );
    case "prompt":
      return (
        <Details summary={<span className="muted">Message to the agent</span>}>
          <pre className="output">{block.text}</pre>
        </Details>
      );
    case "tool":
      return (
        <Details
          summary={
            <>
              <span className={block.failed ? "error-text" : ""}>{block.name}</span>{" "}
              <span className="mono muted">{firstLine(block.input.replace(/\s+/g, " "))}</span>
            </>
          }
        >
          <pre className="output">{block.input}</pre>
          {block.output !== undefined && <pre className="output">{block.output || "(no output)"}</pre>}
        </Details>
      );
    case "note":
      return <p className="muted">{block.text}</p>;
    case "raw":
      return <pre className="output">{block.text}</pre>;
  }
}
