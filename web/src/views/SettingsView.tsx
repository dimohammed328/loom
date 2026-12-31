import { useState } from "react";
import type { Check } from "../../../src/core/types.ts";
import type { ProjectDetail } from "../../../src/server/protocol.ts";
import { api, type Overrides } from "../api/client.ts";
import { useAction, useResource } from "../api/hooks.ts";
import { AutoTextarea, Button, Pending, Section } from "../components/Common.tsx";
import { ConfigEditor } from "../components/ConfigEditor.tsx";

const configChanged = (m: { type: string }) => m.type === "config-changed" || m.type === "project-changed";

/** Settings of loom itself: this machine's health and the defaults every project starts from. */
export function SettingsView() {
  const { data, error } = useResource("config", () => api.config(), configChanged);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Settings</h1>
      </div>
      <Doctor />
      <Section title="Defaults for every project">
        <p className="muted">
          Change these in <code>config.toml</code> in the loom directory. Each value shows whether it is built in (
          <em>defaults</em>) or yours (<em>user</em>).
        </p>
        {data ? <ConfigEditor layers={data.layers} /> : <Pending error={error} what="the configuration" />}
      </Section>
    </div>
  );
}

function Doctor() {
  const { data, error, reload } = useResource("doctor", api.doctor);
  return (
    <Section title="Health" actions={<Button kind="quiet" onClick={reload}>Check again</Button>}>
      {data ? (
        <ul className="card list">
          {data.map((check) => (
            <li key={check.name} className="criterion">
              <span className={check.ok ? "verdict met" : "verdict unmet"} role="img" aria-label={check.ok ? "ok" : "problem"}>
                {check.ok ? "✓" : "✕"}
              </span>
              <div>
                <strong>{check.name}</strong> <span className="muted">{check.detail}</span>
                {!check.ok && check.fix && <div>To fix: {check.fix}</div>}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Pending error={error} what="the health checks" />
      )}
    </Section>
  );
}

export function ProjectSettings({ project }: { project: string }) {
  const { data, error } = useResource(
    `project:${project}`,
    () => api.project(project),
    (m) => (m.type === "project-changed" && m.project === project) || m.type === "config-changed",
  );
  if (!data) return <Pending error={error} what={project} />;
  return (
    <div className="page">
      <div className="page-head">
        <h1>{project}</h1>
      </div>
      <dl className="run-facts">
        <div>
          <dt>Repository</dt>
          <dd className="mono">{data.repo}</dd>
        </div>
        <div>
          <dt>Default branch</dt>
          <dd className="mono">{data.defaultBranch}</dd>
        </div>
        <div>
          <dt>Checkout on this machine</dt>
          <dd className="mono">{data.checkout ?? "none; run `loom project add` inside it"}</dd>
        </div>
      </dl>
      <Checks project={data} />
      <Context project={data} />
      <ProjectConfig project={data} />
    </div>
  );
}

function SaveRow({ busy, onSave, onCancel }: { busy: boolean; onSave: () => void; onCancel: () => void }) {
  return (
    <div className="row">
      <Button kind="primary" disabled={busy} onClick={onSave}>
        Save
      </Button>
      <Button kind="quiet" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

function Checks({ project }: { project: ProjectDetail }) {
  const [draft, setDraft] = useState<Check[]>();
  const { busy, run } = useAction();
  const checks = draft ?? project.checks;
  const set = (i: number, patch: Partial<Check>) =>
    setDraft(checks.map((check, j) => (j === i ? { ...check, ...patch } : check)));
  return (
    <Section title="Checks">
      <p className="muted">Commands that must succeed on every story, run in its worktree.</p>
      <div className="edit-list">
        {checks.map((check, i) => (
          <div key={i} className="edit-row check-row">
            <input aria-label="Name" placeholder="Name" value={check.name} onChange={(e) => set(i, { name: e.target.value })} />
            <input className="mono grow" aria-label="Command" placeholder="Command" value={check.command} onChange={(e) => set(i, { command: e.target.value })} />
            <input
              type="number"
              min={1}
              aria-label="Timeout in seconds"
              placeholder="600 s"
              value={check.timeoutSeconds ?? ""}
              onChange={(e) => set(i, { timeoutSeconds: e.target.value ? Number(e.target.value) : undefined })}
            />
            <button className="icon-btn" aria-label={`Remove ${check.name || "check"}`} onClick={() => setDraft(checks.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        ))}
        <Button kind="quiet" onClick={() => setDraft([...checks, { name: "", command: "" }])}>
          Add check
        </Button>
      </div>
      {draft && (
        <SaveRow
          busy={busy}
          onCancel={() => setDraft(undefined)}
          onSave={async () => {
            if (await run(() => api.updateProject(project.name, { checks: draft }))) setDraft(undefined);
          }}
        />
      )}
    </Section>
  );
}

function Context({ project }: { project: ProjectDetail }) {
  const [draft, setDraft] = useState<string>();
  const { busy, run } = useAction();
  return (
    <Section title="Notes for agents">
      <p className="muted">Markdown given to every agent that works on this project: conventions, pitfalls, how to run things.</p>
      <AutoTextarea aria-label="Notes for agents" minRows={5} value={draft ?? project.context} onChange={setDraft} />
      {draft !== undefined && (
        <SaveRow
          busy={busy}
          onCancel={() => setDraft(undefined)}
          onSave={async () => {
            if (await run(() => api.writeContext(project.name, draft))) setDraft(undefined);
          }}
        />
      )}
    </Section>
  );
}

function ProjectConfig({ project }: { project: ProjectDetail }) {
  const { data, error } = useResource(`config:${project.name}`, () => api.config({ project: project.name }), configChanged);
  const [draft, setDraft] = useState<Overrides>();
  const { busy, run } = useAction();
  return (
    <Section title="Agents and runs">
      <p className="muted">Leave a field empty to inherit its value. The label shows where the current value comes from.</p>
      {data ? (
        <ConfigEditor layers={data.layers} editing="project" value={draft ?? project.overrides ?? {}} onChange={setDraft} />
      ) : (
        <Pending error={error} what="the configuration" />
      )}
      {draft && (
        <SaveRow
          busy={busy}
          onCancel={() => setDraft(undefined)}
          onSave={async () => {
            if (await run(() => api.updateProject(project.name, { overrides: draft }))) setDraft(undefined);
          }}
        />
      )}
    </Section>
  );
}
