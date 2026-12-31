/** The buttons that move an item along, for wherever an item is shown. */
import { useState } from "react";
import type { Item } from "../../../src/core/types.ts";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import { useJobs } from "../api/jobs.tsx";
import { plural } from "../lib/format.ts";
import { href, navigate } from "../router.ts";
import { AutoTextarea, Button, ConfirmButton } from "./Common.tsx";
import { isInReview } from "./Status.tsx";

export function RunButton({ item }: { item: Item }) {
  const { byItem } = useJobs();
  const { busy, run } = useAction();
  const live = byItem.get(item.id);
  if (live) {
    return (
      <a className="btn plain" href={href.run(live.runId)}>
        <span className="dot pulse" /> Watch
      </a>
    );
  }
  if (item.status !== "ready" && item.status !== "running") return null;
  const start = async () => {
    const job = await api.runItem(item.id);
    if (job.runIds[0]) navigate(href.run(job.runIds[0]));
  };
  return (
    <Button
      kind={item.status === "ready" ? "primary" : "plain"}
      disabled={busy}
      onClick={() => run(start)}
      title={item.status === "running" ? "The run was cut off; continue from where it stopped" : undefined}
    >
      {item.status === "running" ? "Resume" : "Run"}
    </Button>
  );
}

/** Approve a draft; an epic together with its draft stories. */
export function ApproveButton({ item, drafts = [] }: { item: Item; drafts?: Item[] }) {
  const { busy, run } = useAction();
  if (item.status !== "draft" && drafts.length === 0) return null;
  const withStories = item.type === "epic" && drafts.length > 0;
  return (
    <Button kind="primary" disabled={busy} onClick={() => run(() => api.approve(item.id, withStories))}>
      {withStories ? `Approve with ${plural(drafts.length, "story", "stories")}` : "Approve"}
    </Button>
  );
}

export function DropButton({ item }: { item: Item }) {
  const { busy, run } = useAction();
  const { byItem } = useJobs();
  if (item.status === "done" || item.status === "dropped" || byItem.has(item.id)) return null;
  const epic = item.type === "epic";
  return (
    <ConfirmButton
      confirm={epic ? "Drop it and its open stories?" : "Drop it?"}
      disabled={busy}
      onConfirm={() => run(() => api.drop(item.id, epic))}
    >
      Drop
    </ConfirmButton>
  );
}

/** For a merge loom has not noticed, such as of a branch without a pull request. */
export function MergedButton({ item }: { item: Item }) {
  const { busy, run } = useAction();
  if (!isInReview(item)) return null;
  return (
    <Button disabled={busy} onClick={() => run(() => api.markMerged(item.id))}>
      Mark merged
    </Button>
  );
}

/** Put an item that gave up back in the queue, with an optional note for the next attempt. */
export function RetryForm({ item }: { item: Item }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const { busy, run } = useAction();
  if (item.status !== "needs-you") return null;
  const review = isInReview(item);
  if (!open) {
    return (
      <Button kind={review ? "plain" : "primary"} onClick={() => setOpen(true)}>
        {review ? "Retry with a note…" : "Retry…"}
      </Button>
    );
  }
  const retry = (start: boolean) =>
    run(async () => {
      await api.retry(item.id, note);
      if (!start) return;
      const job = await api.runItem(item.id);
      if (job.runIds[0]) navigate(href.run(job.runIds[0]));
    });
  return (
    <div className="retry-form">
      <AutoTextarea
        autoFocus
        aria-label="Note for the next attempt"
        placeholder={
          review
            ? "What should change? The agent continues on the same branch and pull request."
            : "What should the next attempt know? (optional)"
        }
        value={note}
        onChange={setNote}
      />
      <div className="row">
        <Button kind="primary" disabled={busy || (review && !note.trim())} onClick={() => retry(true)}>
          Retry now
        </Button>
        <Button disabled={busy || (review && !note.trim())} onClick={() => retry(false)}>
          Mark ready
        </Button>
        <Button kind="quiet" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
