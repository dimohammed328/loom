/** Background jobs of the server, shared by every view. */
import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { RunSummary } from "../../../src/core/types.ts";
import type { Job, LiveRun } from "../../../src/server/protocol.ts";
import { toast } from "../components/Toasts.tsx";
import { api } from "./client.ts";
import { useLive, useResource } from "./hooks.ts";

interface JobsState {
  jobs: Job[];
  /** Runs in progress in the server, by run id. */
  runs: Map<string, LiveRun>;
  /** The same, by item id. */
  byItem: Map<string, LiveRun>;
}

const JobsContext = createContext<JobsState>({ jobs: [], runs: new Map(), byItem: new Map() });
export const useJobs = (): JobsState => useContext(JobsContext);
export const useJob = (id: string | undefined): Job | undefined => useJobs().jobs.find((job) => job.id === id);

const LABEL: Record<Job["kind"], string> = {
  run: "The run",
  drain: "Running everything ready",
  eval: "The replay",
  outcomes: "Refreshing outcomes",
  audit: "The audit",
};

export function JobsProvider({ children }: { children: ReactNode }) {
  const { data: jobs = [], update } = useResource("jobs", api.jobs);

  useLive("runs", (message) => {
    if (message.type === "job") {
      const { job } = message;
      if (job.status === "failed") toast("error", `${LABEL[job.kind]} failed: ${job.error}`);
      if (job.kind === "drain" && job.status === "done") {
        // Items that could not even start have no run to look at.
        for (const { runId, detail } of (job.result ?? []) as RunSummary[]) if (!runId && detail) toast("error", detail);
      }
      update((old) =>
        old.some((known) => known.id === job.id) ? old.map((known) => (known.id === job.id ? job : known)) : [job, ...old],
      );
    } else if (message.type === "driver" && message.event.type === "agent-event") {
      const { runId, role, event } = message.event;
      if (event.type !== "tool" && event.type !== "status") return;
      const activity = event.type === "tool" ? `${event.name} ${event.summary}`.trim() : event.message;
      update((old) =>
        old.map((job) =>
          job.live.some((run) => run.runId === runId)
            ? { ...job, live: job.live.map((run) => (run.runId === runId ? { ...run, role, activity } : run)) }
            : job,
        ),
      );
    }
  });

  const state = useMemo(() => {
    const live = jobs.flatMap((job) => (job.status === "running" ? job.live : []));
    return {
      jobs,
      runs: new Map(live.map((run) => [run.runId, run])),
      byItem: new Map(live.map((run) => [run.itemId, run])),
    };
  }, [jobs]);

  return <JobsContext value={state}>{children}</JobsContext>;
}
