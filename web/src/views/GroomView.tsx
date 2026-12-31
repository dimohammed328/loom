/** Planning with an agent: the chat, next to the plan it proposes. */
import { useCallback, useEffect, useState } from "react";
import type { Plan } from "../../../src/core/types.ts";
import type { GroomSnapshot } from "../../../src/server/protocol.ts";
import { api, ApiError } from "../api/client.ts";
import { useAction, useConnection, useLastProject, useLive, useResource, useVisitProject } from "../api/hooks.ts";
import { live } from "../api/live.ts";
import { AutoTextarea, Button, ConfirmButton, Empty, Pending, Section, Time } from "../components/Common.tsx";
import { toast } from "../components/Toasts.tsx";
import { applyUpdate } from "../lib/groom.ts";
import { href, navigate } from "../router.ts";
import { Chat } from "./Chat.tsx";
import { PlanPanel } from "./PlanPanel.tsx";

/** Start a planning session by saying what to build. */
export function Composer({ project: fixed }: { project?: string }) {
  const { data: projects, error } = useResource("projects", api.projects, (m) => m.type === "project-changed");
  const [chosen, setChosen] = useState(fixed);
  const [text, setText] = useState("");
  const last = useLastProject();
  const { busy, run } = useAction();
  if (error) return <Pending error={error} what="projects" />;
  if (projects?.length === 0) {
    return (
      <Empty>
        No projects yet. Run <code>loom project add</code> inside a repository to add it.
      </Empty>
    );
  }
  const project = chosen ?? projects?.find((p) => p.name === last)?.name ?? projects?.[0]?.name;
  const checkout = projects?.find((p) => p.name === project)?.checkout;
  const start = () =>
    run(async () => {
      const session = await api.createSession(project!, text);
      navigate(href.session(session.id));
    });
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        start();
      }}
    >
      <AutoTextarea
        aria-label="What do you want to build?"
        placeholder="What do you want to build? An agent reads the code, asks what it needs to, and proposes a plan."
        minRows={3}
        value={text}
        onChange={setText}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim() && project) start();
        }}
      />
      <div className="row">
        {!fixed && (
          <select aria-label="Project" value={project ?? ""} onChange={(e) => setChosen(e.target.value)}>
            {projects?.map((p) => (
              <option key={p.name}>{p.name}</option>
            ))}
          </select>
        )}
        {projects && project && !checkout && (
          <span className="error-text">
            No checkout on this machine; run <code>loom project add</code> inside it.
          </span>
        )}
        <span className="spacer" />
        <Button type="submit" kind="primary" disabled={busy || !text.trim() || !checkout}>
          Start planning
        </Button>
      </div>
    </form>
  );
}

const STATE_LABEL: Record<GroomSnapshot["state"], string> = {
  idle: "Your turn",
  working: "Working",
  waiting: "Has a question",
  closed: "Ended",
};

export function GroomStart({ project }: { project: string }) {
  const { data: sessions = [] } = useResource("sessions", api.sessions, (m) => m.type === "groom-list");
  const own = sessions.filter((session) => session.project === project);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Plan new work</h1>
      </div>
      <Composer key={project} project={project} />
      {own.length > 0 && (
        <Section title="Sessions" count={own.length}>
          <div className="card list">
            {own.map((session) => (
              <div key={session.id} className="list-row">
                <a className="row-title" href={href.session(session.id)}>
                  {session.title}
                </a>
                <span className="spacer" />
                {session.hasProposal && <span className="tag">plan to review</span>}
                <span className={session.state === "waiting" ? "tag attention" : "muted"}>{STATE_LABEL[session.state]}</span>
                <span className="muted">
                  <Time at={session.updatedAt} />
                </span>
              </div>
            ))}
          </div>
        </Section>
      )}
      <p className="muted">
        <a href={href.runs({ project, kind: "groom" })}>Earlier planning sessions</a> are in the run log.
      </p>
    </div>
  );
}

export function GroomView({ id }: { id: string }) {
  const [session, setSession] = useState<GroomSnapshot>();
  const [missing, setMissing] = useState<Error>();
  const connection = useConnection();
  const { run } = useAction();
  useVisitProject(session?.project);

  useLive(`groom:${id}`, (message) => {
    if (message.type === "groom-snapshot" && message.session.id === id) {
      setSession(message.session);
    } else if (message.type === "groom" && message.sessionId === id) {
      setSession((old) => old && applyUpdate(old, message.update));
    } else if (message.type === "error" && message.code !== "not-found") {
      toast("error", message.message);
    }
  });

  // The session itself arrives over the socket; this only finds out whether it exists.
  useEffect(() => {
    if (connection !== "open") return;
    api.session(id).then(
      () => setMissing(undefined),
      (error: Error) => setMissing(error instanceof ApiError && error.status === 404 ? error : undefined),
    );
  }, [id, connection]);

  const revise = useCallback(
    (plan: Plan, note: string): boolean => {
      const sent = live.send({ type: "groom-revise", sessionId: id, plan, note });
      if (!sent) toast("error", "Not connected to the server; try again in a moment.");
      return sent;
    },
    [id],
  );

  if (missing) {
    return (
      <Empty>
        <p>This planning session is no longer open: the server was restarted since.</p>
        <a href={href.run(id)}>See what was recorded</a>
      </Empty>
    );
  }
  if (!session) return <Pending what="the session" />;

  return (
    <div className="groom">
      <header className="groom-head">
        <a href={href.project(session.project, "groom")}>{session.project}</a>
        <span>/</span>
        <strong className="ellipsis">{session.title}</strong>
        <span className="spacer" />
        {session.state !== "closed" && (
          <ConfirmButton confirm="End this session?" onConfirm={() => run(() => api.closeSession(id))}>
            End session
          </ConfirmButton>
        )}
      </header>
      <div className={session.proposal ? "groom-body with-plan" : "groom-body"}>
        <Chat session={session} connected={connection === "open"} />
        {session.proposal && <PlanPanel session={session} proposal={session.proposal} onRevise={revise} />}
      </div>
    </div>
  );
}
