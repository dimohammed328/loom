import type { RunRecord } from "../../../src/core/types.ts";
import { useJobs } from "../api/jobs.tsx";
import { Time } from "../components/Common.tsx";
import { OutcomePill } from "../components/Status.tsx";
import { duration } from "../lib/format.ts";
import { href } from "../router.ts";

const KIND: Record<RunRecord["kind"], string> = { run: "Run", eval: "Replay", groom: "Planning", audit: "Audit" };

export function RunsTable({ runs, titles }: { runs: RunRecord[]; titles?: Map<string, string> }) {
  const { runs: live } = useJobs();
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Started</th>
            <th>Kind</th>
            {titles && <th>Item</th>}
            {titles && <th>Project</th>}
            <th>Outcome</th>
            <th>Worker</th>
            <th>Took</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id}>
              <td>
                <a href={href.run(run.id)}>
                  <Time at={run.startedAt} />
                </a>
              </td>
              <td>
                {KIND[run.kind]}
                {run.recipe && run.recipe !== "default" && <span className="muted"> {run.recipe}</span>}
              </td>
              {titles && (
                <td className="ellipsis">
                  {run.itemId ? <a href={href.item(run.itemId)}>{titles.get(run.itemId) ?? run.itemId}</a> : (run.label ?? "")}
                </td>
              )}
              {titles && <td>{run.project}</td>}
              <td>
                <OutcomePill outcome={run.outcome} live={live.has(run.id)} />
              </td>
              <td className="mono">{run.kind === "run" || run.kind === "eval" ? run.config.roles?.worker?.model : ""}</td>
              <td className="tabular">
                {run.endedAt && duration(Date.parse(run.endedAt) - Date.parse(run.startedAt))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
