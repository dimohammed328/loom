import type { Item } from "../../../src/core/types.ts";
import type { PlanToApprove } from "../../../src/server/protocol.ts";
import { api } from "../api/client.ts";
import { useAction, useResource } from "../api/hooks.ts";
import { useJobs } from "../api/jobs.tsx";
import { Button, Details, Empty, Markdown, Pending, PrLink, Section, Time } from "../components/Common.tsx";
import { ApproveButton, DropButton, MergedButton, RetryForm } from "../components/ItemActions.tsx";
import { REASON_LABEL } from "../components/Status.tsx";
import { plural } from "../lib/format.ts";
import { href } from "../router.ts";
import { Composer } from "./GroomView.tsx";

export function InboxView() {
  const { data, error } = useResource("inbox", api.inbox, (m) => m.type === "item-changed" || m.type === "run-changed");
  const { jobs } = useJobs();
  const { busy, run } = useAction();
  const refreshing = jobs.some((job) => job.kind === "outcomes" && job.status === "running");
  if (!data) return <Pending error={error} what="the inbox" />;

  const { approve, needsYou, review } = data;
  return (
    <div className="page">
      <Composer />
      {approve.length + needsYou.length + review.length === 0 && (
        <Empty>Nothing is waiting for you.</Empty>
      )}
      {needsYou.length > 0 && (
        <Section title="Needs you" count={needsYou.length}>
          {needsYou.map((item) => (
            <GaveUp key={item.id} item={item} />
          ))}
        </Section>
      )}
      {approve.length > 0 && (
        <Section title="Plans to approve" count={approve.length}>
          {approve.map((plan) => (
            <PlanCard key={plan.item.id} plan={plan} />
          ))}
        </Section>
      )}
      {review.length > 0 && (
        <Section
          title="In review"
          count={review.length}
          actions={
            <Button kind="quiet" disabled={busy || refreshing} onClick={() => run(() => api.refreshOutcomes())}>
              {refreshing ? "Checking GitHub…" : "Check for merges"}
            </Button>
          }
        >
          {review.map((item) => (
            <article key={item.id} className="card">
              <div className="card-head">
                <ItemTitle item={item} />
                <span className="spacer" />
                {item.prUrl ? <PrLink url={item.prUrl} /> : <span className="mono">{item.branch}</span>}
                <span className="muted">
                  <Time at={item.updatedAt} />
                </span>
              </div>
              <div className="row">
                <MergedButton item={item} />
                <RetryForm item={item} />
                <DropButton item={item} />
              </div>
            </article>
          ))}
        </Section>
      )}
    </div>
  );
}

function ItemTitle({ item }: { item: Item }) {
  return (
    <span className="item-title">
      <a href={href.item(item.id)}>{item.title}</a>
      <span className="muted">
        {item.project}
        {item.type === "epic" && " · epic"}
      </span>
    </span>
  );
}

function GaveUp({ item }: { item: Item }) {
  const { needsYou } = item;
  return (
    <article className="card attention">
      <div className="card-head">
        <ItemTitle item={item} />
        <span className="spacer" />
        <span className="muted">
          <Time at={item.updatedAt} />
        </span>
      </div>
      {needsYou && (
        <>
          <p className="reason">{REASON_LABEL[needsYou.reason]}</p>
          <div className="clamp-scroll">
            <Markdown text={needsYou.detail} />
          </div>
        </>
      )}
      <div className="row">
        <RetryForm item={item} />
        <DropButton item={item} />
        {needsYou?.runId && (
          <a className="btn quiet" href={href.run(needsYou.runId)}>
            See the run
          </a>
        )}
        {item.prUrl && <PrLink url={item.prUrl} />}
      </div>
    </article>
  );
}

function PlanCard({ plan: { item, children } }: { plan: PlanToApprove }) {
  const criteria = [item, ...children].reduce((n, i) => n + i.criteria.length, 0);
  return (
    <article className="card">
      <div className="card-head">
        <ItemTitle item={item} />
        <span className="spacer" />
        <span className="muted">
          {children.length > 0 && `${plural(children.length, "story", "stories")}, `}
          {plural(criteria, "criterion", "criteria")}
        </span>
      </div>
      {children.length > 0 && (
        <ul className="plain-list">
          {children.map((child) => (
            <li key={child.id}>
              <a href={href.item(child.id)}>{child.title}</a>
            </li>
          ))}
        </ul>
      )}
      {item.body && (
        <Details summary="Description">
          <Markdown text={item.body} />
        </Details>
      )}
      <div className="row">
        <ApproveButton item={item} drafts={children} />
        <a className="btn plain" href={href.item(item.id)}>
          Open
        </a>
        <DropButton item={item} />
      </div>
    </article>
  );
}
