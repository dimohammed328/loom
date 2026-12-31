import { useEffect, useRef, useState } from "react";
import type { GroomEntry, GroomSnapshot } from "../../../src/server/protocol.ts";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import { live } from "../api/live.ts";
import { AutoTextarea, Button, Details, Markdown } from "../components/Common.tsx";
import { toast } from "../components/Toasts.tsx";
import { plural } from "../lib/format.ts";
import { type Choice, toAnswers } from "../lib/groom.ts";
import { href, navigate } from "../router.ts";

export function Chat({ session, connected }: { session: GroomSnapshot; connected: boolean }) {
  const { id, state, entries } = session;
  const [text, setText] = useState("");
  const log = useRef<HTMLDivElement>(null);
  /** Follow new text unless the owner has scrolled up to read. */
  const following = useRef(true);

  useEffect(() => {
    if (following.current) log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [entries]);

  const send = () => {
    if (!text.trim() || state !== "idle") return;
    if (live.send({ type: "groom-message", sessionId: id, text })) {
      setText("");
      following.current = true;
    } else {
      toast("error", "Not connected to the server; try again in a moment.");
    }
  };

  return (
    <section className="chat" aria-label="Conversation">
      <div
        className="chat-log"
        ref={log}
        onScroll={({ currentTarget: el }) => {
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {entries.map((entry) => (
          <Entry key={entry.id} entry={entry} session={session} />
        ))}
        {state === "working" && (
          <p className="muted working" role="status">
            <span className="dot pulse" /> Working…
          </p>
        )}
      </div>
      {state === "closed" ? (
        <p className="chat-ended muted">This session has ended.</p>
      ) : (
        <form
          className="chat-input"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <AutoTextarea
            autoFocus
            aria-label="Message"
            placeholder={state === "waiting" ? "Answer the question above" : "Message"}
            disabled={state === "waiting"}
            minRows={1}
            value={text}
            onChange={setText}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          {state === "idle" ? (
            <Button type="submit" kind="primary" disabled={!connected || !text.trim()}>
              Send
            </Button>
          ) : (
            <Button onClick={() => live.send({ type: "groom-interrupt", sessionId: id })}>Stop</Button>
          )}
        </form>
      )}
    </section>
  );
}

function Entry({ entry, session }: { entry: GroomEntry; session: GroomSnapshot }) {
  switch (entry.kind) {
    case "user":
      return (
        <div className="bubble">
          {entry.text}
          {entry.editedPlan && <div className="bubble-note">Sent with your edits to the plan</div>}
        </div>
      );
    case "assistant":
      return <Markdown text={entry.text} />;
    case "activity": {
      const last = entry.steps.at(-1)!;
      const describe = (step: typeof last) => (step.name === "propose_plan" ? "Wrote a plan" : `${step.name} ${step.summary}`);
      return entry.steps.length === 1 ? (
        <p className="step mono">{describe(last)}</p>
      ) : (
        <Details
          className="steps"
          summary={
            <span className="step mono">
              {describe(last)} <span className="muted">({plural(entry.steps.length, "step")})</span>
            </span>
          }
        >
          {entry.steps.map((step, i) => (
            <p key={i} className="step mono">
              {describe(step)}
            </p>
          ))}
        </Details>
      );
    }
    case "question":
      return <QuestionCard entry={entry} sessionId={session.id} />;
    case "proposal":
      return <p className="event">{entry.revision === 1 ? "Proposed a plan" : `Proposed version ${entry.revision} of the plan`}</p>;
    case "applied":
      return <Applied entry={entry} project={session.project} />;
    case "error":
      return <p className="event error-text">{entry.text}</p>;
  }
}

function Applied({ entry, project }: { entry: Extract<GroomEntry, { kind: "applied" }>; project: string }) {
  const { busy, run } = useAction();
  return (
    <div className="card">
      <strong>
        Created {plural(entry.created.length, "item")}, {entry.ready ? "ready to run" : "as drafts"}
      </strong>
      <ul className="plain-list">
        {entry.created.map(({ id, title }) => (
          <li key={id}>
            <a href={href.item(id)}>{title}</a>
          </li>
        ))}
      </ul>
      <div className="row">
        {entry.ready && (
          <Button
            kind="primary"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api.drain(project);
                navigate(href.project(project));
              })
            }
          >
            Run everything ready
          </Button>
        )}
        <a className="btn plain" href={href.project(project)}>
          Go to the project
        </a>
      </div>
    </div>
  );
}

function QuestionCard({ entry, sessionId }: { entry: Extract<GroomEntry, { kind: "question" }>; sessionId: string }) {
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  if (entry.state !== "open") {
    return (
      <dl className="card answered">
        {entry.questions.map((question) => (
          <div key={question.id}>
            <dt>{question.question}</dt>
            <dd>{entry.answers?.[question.id] ?? <span className="muted">Skipped</span>}</dd>
          </div>
        ))}
      </dl>
    );
  }
  const answers = toAnswers(entry.questions, choices);
  const reply = (value: Record<string, string> | null) => {
    if (!live.send({ type: "groom-answer", sessionId, entryId: entry.id, answers: value })) {
      toast("error", "Not connected to the server; try again in a moment.");
    }
  };
  return (
    <form
      className="card question"
      onSubmit={(e) => {
        e.preventDefault();
        if (answers) reply(answers);
      }}
    >
      {entry.questions.map((question) => {
        const choice = choices[question.id] ?? { picked: [], other: "" };
        const set = (next: Partial<Choice>) => setChoices({ ...choices, [question.id]: { ...choice, ...next } });
        return (
          <fieldset key={question.id}>
            <legend>{question.question}</legend>
            {question.options?.map(({ label, description }) => {
              const checked = choice.picked.includes(label);
              return (
                <label key={label} className="option">
                  <input
                    type={question.multiSelect ? "checkbox" : "radio"}
                    name={`${entry.id}-${question.id}`}
                    checked={checked}
                    onChange={() => {
                      if (!question.multiSelect) set({ picked: [label], other: "" });
                      else set({ picked: checked ? choice.picked.filter((p) => p !== label) : [...choice.picked, label] });
                    }}
                  />
                  <span>
                    {label}
                    {description && <span className="muted"> {description}</span>}
                  </span>
                </label>
              );
            })}
            <input
              aria-label={`Your own answer to: ${question.question}`}
              placeholder={question.options?.length ? "Or your own answer" : "Your answer"}
              value={choice.other}
              onChange={(e) => set({ other: e.target.value, ...(!question.multiSelect && { picked: [] }) })}
            />
          </fieldset>
        );
      })}
      <div className="row">
        <Button type="submit" kind="primary" disabled={!answers}>
          Answer
        </Button>
        <Button kind="quiet" onClick={() => reply(null)}>
          Skip
        </Button>
      </div>
    </form>
  );
}
