import { useMemo, useState } from "react";
import type { RunKind, RunOutcome } from "../../../src/core/types.ts";
import { api } from "../api/client.ts";
import { lastProject, useAction, useResource } from "../api/hooks.ts";
import { useJobs } from "../api/jobs.tsx";
import { AutoTextarea, Button, Details, Empty, Markdown, Pending, Section, Time } from "../components/Common.tsx";
import { href, navigate } from "../router.ts";
import { RunsTable } from "./RunsTable.tsx";

const LIMIT = 200;

export function RunsView({ query }: { query: Record<string, string> }) {
  const { project, kind, outcome } = query;
  const { data: projects = [] } = useResource("projects", api.projects, (m) => m.type === "project-changed");
  const { data: runs, error } = useResource(
    `runs:${project}:${kind}:${outcome}`,
    () => api.runs({ project, kind: kind as RunKind, outcome: outcome as RunOutcome, limit: LIMIT }),
    (m) => m.type === "run-changed",
  );
  const { data: titles } = useResource(
    `titles:${projects.map((p) => p.name)}`,
    async () => {
      const trees = await Promise.all(projects.map((p) => api.tree(p.name)));
      return new Map(
        trees
          .flatMap((tree) => [...tree.epics.flatMap(({ epic, stories }) => [epic, ...stories]), ...tree.stories])
          .map((item) => [item.id, item.title]),
      );
    },
  );
  const filter = (name: string, label: string, options: string[]) => (
    <label>
      {label}{" "}
      <select value={query[name] ?? ""} onChange={(e) => navigate(href.runs({ ...query, [name]: e.target.value }))}>
        <option value="">Any</option>
        {options.map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="page wide">
      <div className="page-head">
        <h1>Runs</h1>
        <span className="spacer" />
        {filter("project", "Project", projects.map((p) => p.name))}
        {filter("kind", "Kind", ["run", "eval", "groom", "audit"])}
        {filter("outcome", "Outcome", ["running", "done", "needs-you", "failed", "aborted"])}
      </div>
      {!runs ? (
        <Pending error={error} what="runs" />
      ) : runs.length === 0 ? (
        <Empty>No runs match.</Empty>
      ) : (
        <>
          <RunsTable runs={runs} titles={titles ?? new Map()} />
          {runs.length === LIMIT && <p className="muted">Showing the latest {LIMIT}.</p>}
        </>
      )}
      <QueryBox />
      <Audits projects={projects.map((p) => p.name)} preferred={project} />
    </div>
  );
}

const QUERIES: Record<string, string> = {
  "Fix rounds by worker model": `WITH workers AS (
  SELECT run_id, model, COUNT(*) AS calls FROM invocations WHERE role = 'worker' GROUP BY run_id, model
)
SELECT model, COUNT(*) AS runs, ROUND(AVG(calls - 1), 2) AS avg_fix_rounds,
  ROUND(100.0 * SUM(runs.outcome = 'done') / COUNT(*)) AS pct_done
FROM workers JOIN runs ON runs.id = workers.run_id
WHERE runs.recipe != 'best-of-n'
GROUP BY model ORDER BY runs DESC`,
  "Cost by role": `SELECT role, model, COUNT(*) AS calls, SUM(output_tokens) AS output_tokens,
  ROUND(SUM(cost_usd), 2) AS cost_usd, ROUND(AVG(duration_ms) / 60000.0, 1) AS avg_minutes
FROM invocations GROUP BY role, model ORDER BY cost_usd DESC`,
  "Pass rate by prompt": `SELECT i.prompt_template, i.prompt_hash, COUNT(DISTINCT r.id) AS runs,
  ROUND(100.0 * COUNT(DISTINCT CASE WHEN r.outcome = 'done' THEN r.id END) / COUNT(DISTINCT r.id)) AS pct_done,
  MIN(i.started_at) AS first_used
FROM invocations i JOIN runs r ON r.id = i.run_id
WHERE r.kind = 'run' AND r.outcome != 'running'
GROUP BY i.prompt_template, i.prompt_hash ORDER BY i.prompt_template, first_used DESC`,
};

function QueryBox() {
  const [sql, setSql] = useState(Object.values(QUERIES)[0]!);
  const [rows, setRows] = useState<Record<string, unknown>[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const execute = async (text: string) => {
    setBusy(true);
    try {
      setRows(await api.query(text));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Query the run log">
      <div className="row">
        {Object.entries(QUERIES).map(([name, text]) => (
          <Button
            key={name}
            kind="quiet"
            onClick={() => {
              setSql(text);
              execute(text);
            }}
          >
            {name}
          </Button>
        ))}
      </div>
      <AutoTextarea
        className="mono"
        aria-label="SQL"
        spellCheck={false}
        value={sql}
        onChange={setSql}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) execute(sql);
        }}
      />
      <div className="row">
        <Button kind="primary" disabled={busy || !sql.trim()} onClick={() => execute(sql)}>
          Run query
        </Button>
        <span className="muted">Tables: runs, invocations, checks, verdicts, statuses, outcomes</span>
      </div>
      {error && <p className="error-text">{error}</p>}
      {rows && !error && <ResultTable rows={rows} />}
    </Section>
  );
}

function ResultTable({ rows }: { rows: Record<string, unknown>[] }) {
  const shown = rows.slice(0, 500);
  const columns = Object.keys(rows[0] ?? {});
  if (!rows.length) return <Empty>No rows.</Empty>;
  return (
    <>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column} className="plain-case">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, i) => (
              <tr key={i}>
                {columns.map((column) => (
                  <td key={column} className={typeof row[column] === "number" ? "tabular number" : "cell-clip"}>
                    {String(row[column] ?? "")}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length && (
        <p className="muted">
          Showing {shown.length} of {rows.length} rows.
        </p>
      )}
    </>
  );
}

function Audits({ projects, preferred }: { projects: string[]; preferred?: string }) {
  const [chosen, setChosen] = useState<string>();
  const [focus, setFocus] = useState("");
  const { jobs } = useJobs();
  const { busy, run } = useAction();
  const project = chosen ?? [preferred, lastProject.get()].find((name) => name && projects.includes(name)) ?? projects[0];
  const { data: files } = useResource(
    project && `audits:${project}`,
    () => api.audits(project!),
    (m) => m.type === "project-changed" && m.project === project,
  );
  const auditing = jobs.find((job) => job.kind === "audit" && job.status === "running" && job.project === project);
  const refreshing = jobs.some((job) => job.kind === "outcomes" && job.status === "running");
  const names = useMemo(() => files?.map((file) => file.name) ?? [], [files]);
  if (!project) return null;
  return (
    <Section
      title="Audits"
      count={names.length}
      actions={
        <Button kind="quiet" disabled={busy || refreshing} onClick={() => run(() => api.refreshOutcomes(project))}>
          {refreshing ? "Checking GitHub…" : "Refresh PR outcomes"}
        </Button>
      }
    >
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          run(() => api.startAudit(project, focus));
        }}
      >
        <select aria-label="Project to audit" value={project} onChange={(e) => setChosen(e.target.value)}>
          {projects.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <input className="grow" aria-label="Focus" placeholder="Anything to focus on? (optional)" value={focus} onChange={(e) => setFocus(e.target.value)} />
        {auditing ? (
          <Button onClick={() => run(() => api.abortJob(auditing.id))}>Stop the audit</Button>
        ) : (
          <Button type="submit" disabled={busy}>
            Start audit
          </Button>
        )}
      </form>
      {auditing && <p className="muted">An agent is reading the run history. The report appears here when it is done.</p>}
      {files?.map((file) => (
        <Details
          key={file.name}
          className="card"
          summary={
            <>
              {file.name.replace(/\.md$/, "")} <span className="muted"><Time at={file.modifiedAt} /></span>
            </>
          }
        >
          <Report project={project} name={file.name} />
        </Details>
      ))}
    </Section>
  );
}

function Report({ project, name }: { project: string; name: string }) {
  const { data, error } = useResource(`audit:${project}/${name}`, () => api.audit(project, name));
  return data ? <Markdown text={data.text} /> : <Pending error={error} what="the report" />;
}
