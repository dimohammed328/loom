import { useMemo, useRef, useState } from "react";
import type { AgentEvent, InvocationRecord, RoleName, RunRecord } from "../../../src/core/types.ts";
import type { EvalComparison, EvalSide } from "../../../src/server/protocol.ts";
import { api, type Overrides } from "../api/client.ts";
import { useAction, useLive, useResource, useTick, useVisitProject } from "../api/hooks.ts";
import { useJobs } from "../api/jobs.tsx";
import { Button, Details, Markdown, Pending, PrLink, Time } from "../components/Common.tsx";
import { ConfigEditor } from "../components/ConfigEditor.tsx";
import { OutcomePill, StatusTag } from "../components/Status.tsx";
import { Transcript } from "../components/Transcript.tsx";
import { clock, cost, count, duration, tokens } from "../lib/format.ts";
import { buildTimeline, mergeEvent, runTotals, type TimelineEntry } from "../lib/timeline.ts";
import { href } from "../router.ts";

const KIND: Record<RunRecord["kind"], string> = { run: "Run", eval: "Replay", groom: "Planning session", audit: "Audit" };

/** What the agent is saying and doing right now; replaced by the invocation record when it ends. */
interface Current {
  role: RoleName;
  steps: string[];
  text: string;
}

const MAX_STEPS = 6;

function advance(current: Current | undefined, role: RoleName, event: AgentEvent): Current {
  const base = current?.role === role ? current : { role, steps: [], text: "" };
  switch (event.type) {
    case "text-delta":
      return { ...base, text: base.text + event.text };
    case "text":
      return { ...base, text: event.text };
    case "tool":
      return { ...base, text: "", steps: [...base.steps, `${event.name} ${event.summary}`.trim()].slice(-MAX_STEPS) };
    case "status":
      return { ...base, steps: [...base.steps, event.message].slice(-MAX_STEPS) };
  }
}

export function RunView({ id }: { id: string }) {
  const { runs } = useJobs();
  const live = runs.get(id);
  const hosted = useRef(false);
  hosted.current = live !== undefined;
  const { data, error, reload, update } = useResource(
    `run:${id}`,
    () => api.run(id),
    // Events of a run hosted here arrive one by one; runs of another process are read again.
    (m) => m.type === "run-changed" && m.runId === id && !hosted.current,
  );
  const [current, setCurrent] = useState<Current>();
  const [replaying, setReplaying] = useState(false);
  const { busy, run } = useAction();
  useTick(1000, live !== undefined);
  useVisitProject(data?.record.project);

  useLive(`run:${id}`, (message) => {
    if (message.type !== "driver" || message.event.runId !== id) return;
    const { event } = message;
    if (event.type === "agent-event") {
      setCurrent((old) => advance(old, event.role, event.event));
    } else if (event.type === "run-event") {
      if (event.event.type === "invocation") setCurrent(undefined);
      update((detail) => ({ ...detail, events: mergeEvent(detail.events, event.event) }));
    } else if (event.type === "run-finished") {
      setCurrent(undefined);
      reload();
    }
  });

  const timeline = useMemo(() => buildTimeline(data?.events ?? []), [data?.events]);
  const totals = useMemo(() => runTotals(data?.events ?? []), [data?.events]);
  const { data: item } = useResource(data?.record.itemId && `item:${data.record.itemId}`, () =>
    api.item(data!.record.itemId!),
  );
  if (!data) return <Pending error={error} what="this run" />;

  const { record } = data;
  const elapsed = (record.endedAt ? Date.parse(record.endedAt) : Date.now()) - Date.parse(record.startedAt);
  const replayable = record.outcome !== "running" && record.itemId && record.baseSha && item?.item.type === "story";
  const unhosted = record.outcome === "running" && !live && record.kind !== "groom";

  return (
    <div className="page">
      <nav className="crumbs" aria-label="Breadcrumb">
        <a href={href.project(record.project)}>{record.project}</a>
        {record.itemId && (
          <>
            <span>/</span>
            <a href={href.item(record.itemId)}>{item?.item.title ?? record.itemId}</a>
          </>
        )}
      </nav>
      <div className="page-head">
        <h1>{KIND[record.kind]}</h1>
        <OutcomePill outcome={record.outcome} live={live !== undefined} />
        <span className="spacer" />
        {live && (
          <Button kind="danger" disabled={busy} onClick={() => run(() => api.abortRun(id))} title="Also stops anything started together with it">
            Stop
          </Button>
        )}
        {replayable && (
          <Button onClick={() => setReplaying(!replaying)}>Replay with different settings</Button>
        )}
      </div>

      <dl className="run-facts">
        <Fact label="Started">
          <Time at={record.startedAt} />
        </Fact>
        {(record.endedAt || live) && <Fact label="Took">{duration(elapsed)}</Fact>}
        {record.recipe && <Fact label="Recipe">{record.recipe}</Fact>}
        <Fact label="Agent calls">{totals.invocations}</Fact>
        {totals.invocations > 0 && (
          <Fact label="Tokens">
            {count(totals.inputTokens)} in, {count(totals.outputTokens)} out
          </Fact>
        )}
        {totals.costUsd !== undefined && <Fact label="Estimated cost">{cost(totals.costUsd)}</Fact>}
        {record.branch && <Fact label="Branch"><span className="mono">{record.branch}</span></Fact>}
        {record.prUrl && <Fact label="PR"><PrLink url={record.prUrl} /></Fact>}
        {record.evalOf && <Fact label="Replay of"><a href={href.run(record.evalOf)}>original run</a></Fact>}
        {record.label && <Fact label="Settings"><span className="mono">{record.label}</span></Fact>}
      </dl>

      {unhosted && (
        <p className="notice">
          This run is not hosted by this server. It is running elsewhere, such as in a terminal, or was cut off; run the
          item again to continue it.
        </p>
      )}
      {replaying && <Replay record={record} onStarted={() => setReplaying(false)} />}
      <EvalResults runId={id} />

      <ol className="timeline">
        {timeline.map((entry) => (
          <Entry key={entry.seq} entry={entry} record={record} />
        ))}
        {live && (
          <li className="entry current">
            <div className="entry-head">
              <span className="dot pulse" />
              <strong>{current?.role ?? live.role ?? "Working"}</strong>
              <span className="muted">in progress</span>
            </div>
            {(current?.steps ?? (live.activity ? [live.activity] : [])).map((step, i) => (
              <div key={i} className="step mono">
                {step}
              </div>
            ))}
            {current?.text && <Markdown text={current.text} />}
          </li>
        )}
      </ol>
      {timeline.length === 0 && !live && <p className="muted">Nothing was recorded.</p>}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Entry({ entry, record }: { entry: TimelineEntry; record: RunRecord }) {
  const at = <span className="muted tabular entry-time">{clock(entry.at)}</span>;
  switch (entry.kind) {
    case "invocation":
      return <Invocation invocation={entry.invocation} runId={record.id} time={at} />;
    case "check": {
      const { check, verdict } = entry;
      const ok = check.exitCode === 0;
      return (
        <li className="entry">
          <div className="entry-head">
            <Mark ok={ok} />
            <strong>{check.name.replace(/^criterion:/, "Criterion ")}</strong>
            <code className="mono ellipsis">{check.command}</code>
            <span className="spacer" />
            <span className="muted">
              {ok ? "passed" : `exit ${check.exitCode}`}, {duration(check.durationMs)}
            </span>
            {at}
          </div>
          {verdict && verdict.status === "unmet" && ok && <p>{verdict.evidence}</p>}
          {check.outputTail.trim() && (
            <Details summary="Output">
              <pre className="output">{check.outputTail}</pre>
            </Details>
          )}
        </li>
      );
    }
    case "verdicts":
      return (
        <li className="entry">
          <div className="entry-head">
            <strong>{entry.verdicts[0]?.by === "validator" ? "Validator's verdicts" : "Verdicts"}</strong>
            <span className="spacer" />
            {at}
          </div>
          {entry.verdicts.map((verdict) => (
            <div key={verdict.seq} className="verdict-row">
              <Mark ok={verdict.status === "met"} />
              <span className="mono">{verdict.criterionId}</span>
              <span>{verdict.evidence}</span>
            </div>
          ))}
        </li>
      );
    case "status": {
      const { status } = entry;
      return (
        <li className="entry slim">
          <div className="entry-head">
            {status.itemId !== record.itemId && <a href={href.item(status.itemId)}>{status.itemId}</a>}
            <StatusTag status={status.from} /> → <StatusTag status={status.to} />
            <span className="spacer" />
            {at}
          </div>
          {status.detail && <Markdown text={status.detail} />}
        </li>
      );
    }
    case "outcome":
      return (
        <li className="entry slim">
          <div className="entry-head">
            <strong>{entry.outcome.kind.replace("-", " ")}</strong>
            <span>{entry.outcome.detail}</span>
            <span className="spacer" />
            <span className="muted">
              <Time at={entry.at} />
            </span>
          </div>
        </li>
      );
    case "log":
      return (
        <li className="entry slim">
          <div className="entry-head">
            <span className="muted log-text">{entry.log.message}</span>
            <span className="spacer" />
            {at}
          </div>
        </li>
      );
  }
}

const Mark = ({ ok }: { ok: boolean }) => (
  <span className={ok ? "verdict met" : "verdict unmet"} role="img" aria-label={ok ? "passed" : "failed"}>
    {ok ? "✓" : "✕"}
  </span>
);

function Invocation({ invocation, runId, time }: { invocation: InvocationRecord; runId: string; time: React.ReactNode }) {
  const { role, attempt, backend, effort, ok, error, usage, diffStat, output } = invocation;
  const model = invocation.reportedModel ?? invocation.model;
  return (
    <li className="entry">
      <div className="entry-head">
        <Mark ok={ok} />
        <strong>
          {role}
          {attempt > 1 && ` #${attempt}`}
        </strong>
        <span className="muted ellipsis">
          {backend} / {model}, {effort} effort
        </span>
        <span className="spacer" />
        <span className="muted">{duration(invocation.durationMs)}</span>
        {time}
      </div>
      <p className="muted">
        {tokens(usage)}
        {usage.costUsd !== undefined && `, ${cost(usage.costUsd)}`}
        {diffStat && `, ${diffStat.files} files +${diffStat.insertions} −${diffStat.deletions}`}
      </p>
      {error && (
        <p className="error-text">
          {error.kind}: {error.message}
        </p>
      )}
      <InvocationSummary output={output} text={invocation.text} />
      <div className="entry-details">
        <Details summary="Prompt">
          <p className="muted mono">
            {invocation.promptTemplate} @ {invocation.promptHash}
          </p>
          <pre className="output">{invocation.prompt}</pre>
        </Details>
        {output !== undefined && (
          <Details summary="Structured output">
            <pre className="output">{JSON.stringify(output, null, 2)}</pre>
          </Details>
        )}
        {invocation.transcript && (
          <Details summary="Transcript">
            <Transcript runId={runId} invocationId={invocation.id} />
          </Details>
        )}
      </div>
    </li>
  );
}

/** Reports have a summary; anything else shows its final text. */
function InvocationSummary({ output, text }: { output: unknown; text: string }) {
  const summary = (output as { summary?: unknown } | undefined)?.summary;
  const shown = typeof summary === "string" ? summary : output === undefined ? text : "";
  return shown.trim() ? <Markdown text={shown} /> : null;
}

function Replay({ record, onStarted }: { record: RunRecord; onStarted: () => void }) {
  const [overrides, setOverrides] = useState<Overrides>({});
  const { busy, run } = useAction();
  const { jobs } = useJobs();
  const running = jobs.some((job) => job.kind === "eval" && job.evalOf === record.id && job.status === "running");
  return (
    <div className="card">
      <p>
        Runs the same item again from the same starting commit in a scratch checkout, and compares the results. Nothing is
        pushed, and the item does not change.
      </p>
      <ConfigEditor
        layers={[{ source: "original run", values: record.config }]}
        groups={["worker", "validator", "run"]}
        editing="replay"
        value={overrides}
        onChange={setOverrides}
      />
      <div className="row">
        <Button kind="primary" disabled={busy || running} onClick={() => run(() => api.evalRun(record.id, overrides).then(onStarted))}>
          {running ? "Replaying…" : "Start replay"}
        </Button>
      </div>
    </div>
  );
}

function EvalResults({ runId }: { runId: string }) {
  const { jobs } = useJobs();
  return jobs
    .filter((job) => job.kind === "eval" && job.evalOf === runId)
    .map((job) => (
      <div key={job.id} className="card">
        <div className="entry-head">
          <strong>Replay</strong>
          <span className="muted">
            <Time at={job.startedAt} />
          </span>
          <span className="spacer" />
          {job.live[0] && <a href={href.run(job.live[0].runId)}>Watch</a>}
          {job.status === "running" ? <span className="muted">running…</span> : job.status !== "done" && <span className="error-text">{job.error ?? job.status}</span>}
        </div>
        {job.status === "done" && <Comparison result={job.result as EvalComparison} />}
      </div>
    ));
}

const MEASURES: [string, (side: EvalSide) => string][] = [
  ["Outcome", (s) => s.outcome],
  ["Criteria met", (s) => `${s.criteriaMet} of ${s.criteriaTotal}`],
  ["Checks passed", (s) => `${s.checksPassed} of ${s.checksTotal}`],
  ["Fix rounds", (s) => String(s.fixRounds)],
  ["Agent calls", (s) => String(s.invocations)],
  ["Tokens", (s) => `${count(s.inputTokens)} in, ${count(s.outputTokens)} out`],
  ["Estimated cost", (s) => cost(s.costUsd)],
  ["Working time", (s) => duration(s.durationMs)],
];

function Comparison({ result: { original, replay, criteria } }: { result: EvalComparison }) {
  const differing = criteria.filter((c) => c.original !== c.replay);
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th />
            <th>
              Original <span className="mono plain-case">{original.label}</span>
            </th>
            <th>
              <a href={href.run(replay.runId)}>Replay</a> <span className="mono plain-case">{replay.label}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {MEASURES.map(([label, value]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{value(original)}</td>
              <td>{value(replay)}</td>
            </tr>
          ))}
          {differing.map((c) => (
            <tr key={c.id}>
              <th scope="row">Criterion {c.id}</th>
              <td>{c.original}</td>
              <td>{c.replay}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
