import type { Item, NeedsYou, RunOutcome, Status } from "../../../src/core/types.ts";

/** What the owner cares to tell apart: published work waiting for a merge is not a problem to solve. */
export type ShownStatus = Status | "in-review";

export const isInReview = (item: Item): boolean => item.status === "needs-you" && item.needsYou?.reason === "review";
export const shownStatus = (item: Item): ShownStatus => (isInReview(item) ? "in-review" : item.status);

export const STATUS_LABEL: Record<ShownStatus, string> = {
  draft: "Draft",
  ready: "Ready",
  running: "Running",
  "needs-you": "Needs you",
  "in-review": "In review",
  done: "Done",
  dropped: "Dropped",
};

export const REASON_LABEL: Record<NeedsYou["reason"], string> = {
  "plan-approval": "Plan needs approval",
  "budget-exhausted": "Ran out of fix rounds",
  "checks-failing": "Checks are failing",
  "merge-conflict": "Merge conflict",
  "agent-error": "Agent error",
  "usage-limit": "Usage limit reached",
  review: "Waiting for you to merge",
  "publish-failed": "Could not publish the work",
  "criteria-unmet": "The combined result does not pass",
};

/** A markdown-style checkbox whose fill shows the status. */
export function StatusGlyph({ status, size = 16 }: { status: ShownStatus; size?: number }) {
  const color = `var(--st-${status}-dot)`;
  const box = <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" stroke={color} strokeWidth="2" />;
  const line = { stroke: color, strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <svg className="glyph" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      {status === "done" ? (
        <>
          <rect x="3" y="3" width="18" height="18" rx="5" fill={color} />
          <path d="M7.5 12.5l3 3 6-6.5" {...line} stroke="var(--surface)" strokeWidth="2.2" />
        </>
      ) : (
        <>
          {status === "draft" ? (
            <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" stroke={color} strokeWidth="2" strokeDasharray="3.5 3" />
          ) : (
            box
          )}
          {status === "running" && <path d="M3.5 12a8.5 8.5 0 008.5 8.5v-17A8.5 8.5 0 003.5 12z" fill={color} />}
          {status === "needs-you" && <path d="M12 7.5v5.5M12 16.4v.1" {...line} strokeWidth="2.4" />}
          {status === "in-review" && <circle cx="12" cy="12" r="3.6" fill={color} />}
          {status === "dropped" && <path d="M8 12h8" {...line} />}
        </>
      )}
    </svg>
  );
}

export function StatusTag({ status }: { status: ShownStatus }) {
  return (
    <span className="status-tag" style={{ color: `var(--st-${status}-fg)` }}>
      <StatusGlyph status={status} />
      {STATUS_LABEL[status]}
    </span>
  );
}

const OUTCOME: Record<RunOutcome, { label: string; tone: Status }> = {
  running: { label: "Running", tone: "running" },
  done: { label: "Done", tone: "done" },
  "needs-you": { label: "Needs you", tone: "needs-you" },
  failed: { label: "Failed", tone: "needs-you" },
  aborted: { label: "Stopped", tone: "dropped" },
};

/** `live`: the run is hosted by this server. A "running" record without that may be elsewhere, or cut off. */
export function OutcomePill({ outcome, live = false }: { outcome: RunOutcome; live?: boolean }) {
  const { label, tone } = OUTCOME[outcome];
  const unknown = outcome === "running" && !live;
  return (
    <Pill tone={unknown ? "dropped" : tone} pulse={live}>
      {unknown ? "Unfinished" : label}
    </Pill>
  );
}

export function Pill({ tone, pulse, children }: { tone: Status; pulse?: boolean; children: React.ReactNode }) {
  return (
    <span className="pill" style={{ background: `var(--st-${tone}-bg)`, color: `var(--st-${tone}-fg)` }}>
      <span className={pulse ? "dot pulse" : "dot"} style={{ background: `var(--st-${tone}-dot)` }} />
      {children}
    </span>
  );
}

const ORDER: ShownStatus[] = ["done", "in-review", "running", "needs-you", "ready", "draft"];

/** One bar split by the stories' statuses. */
export function StatusBar({ items }: { items: Item[] }) {
  const counts = ORDER.map((status) => ({ status, n: items.filter((item) => shownStatus(item) === status).length }));
  const text = counts.flatMap(({ status, n }) => (n ? `${n} ${STATUS_LABEL[status].toLowerCase()}` : [])).join(", ");
  return (
    <span className="status-bar" role="img" aria-label={text || "no stories"} title={text}>
      {counts.map(({ status, n }) =>
        n ? <span key={status} style={{ flexGrow: n, background: `var(--st-${status}-dot)` }} /> : null,
      )}
    </span>
  );
}
