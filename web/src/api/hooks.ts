/** React bindings for the REST client and the live connection. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ServerMessage, Topic } from "../../../src/server/protocol.ts";
import { toast } from "../components/Toasts.tsx";
import { type Connection, live } from "./live.ts";

export interface Resource<T> {
  data?: T;
  error?: Error;
  reload(): void;
  /** Replace the data locally, e.g. with an event that arrived live. */
  update(change: (data: T) => T): void;
}

/**
 * Load data and keep it fresh: again when `key` changes, when a live message
 * matches `refresh`, and after a lost connection comes back. Old data stays
 * visible while new data loads.
 */
export function useResource<T>(
  key: string | undefined,
  load: () => Promise<T>,
  refresh?: (message: ServerMessage) => boolean,
): Resource<T> {
  const [state, setState] = useState<{ key?: string; data?: T; error?: Error }>({});
  const latest = useRef({ key, load, refresh });
  latest.current = { key, load, refresh };
  const request = useRef({ busy: false, again: false });

  const reload = useCallback(() => {
    const current = request.current;
    if (current.busy) {
      // One more load after the current one covers any number of changes in between.
      current.again = true;
      return;
    }
    const { key: wanted, load: run } = latest.current;
    if (wanted === undefined) return;
    current.busy = true;
    run()
      .then(
        (data) => ({ key: wanted, data }),
        (error: Error) => ({ key: wanted, error }),
      )
      .then((next) => {
        current.busy = false;
        if (latest.current.key === wanted) {
          setState((old) => ("error" in next && old.key === wanted ? { ...old, ...next } : next));
        }
        if (current.again || latest.current.key !== wanted) {
          current.again = false;
          reload();
        }
      });
  }, []);

  useEffect(reload, [key, reload]);

  useEffect(
    () =>
      live.listen((message) => {
        if ((message.type === "hello" && live.interrupted) || latest.current.refresh?.(message)) reload();
      }),
    [reload],
  );

  const update = useCallback((change: (data: T) => T) => {
    setState((old) => (old.data === undefined ? old : { ...old, data: change(old.data) }));
  }, []);

  const current = state.key === key ? state : {};
  return { data: current.data, error: current.error, reload, update };
}

/** Call `handler` for every message; subscribes to `topic` while mounted. */
export function useLive(topic: Topic | undefined, handler: (message: ServerMessage) => void): void {
  const latest = useRef(handler);
  latest.current = handler;
  // Listen before subscribing, so the catch-up message is not missed.
  useEffect(() => live.listen((message) => latest.current(message)), []);
  useEffect(() => (topic ? live.topic(topic) : undefined), [topic]);
}

export const useConnection = (): Connection => useSyncExternalStore(live.onConnection, () => live.connection);

/** Run something the user asked for: tracks progress and reports a failure as a toast. */
export function useAction(): { busy: boolean; run(action: () => Promise<unknown>): Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      return true;
    } catch (error) {
      toast("error", (error as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, run };
}

/** Re-render on an interval, for elapsed times. */
export function useTick(ms: number, active = true): void {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick((n) => n + 1), ms);
    return () => clearInterval(timer);
  }, [ms, active]);
}

const PROJECT_KEY = "loom-project";
const projectListeners = new Set<() => void>();

/** The project last looked at: shown in the top bar and preselected elsewhere. */
export const lastProject = {
  get: (): string | undefined => localStorage.getItem(PROJECT_KEY) ?? undefined,
  set(name: string): void {
    if (name === lastProject.get()) return;
    localStorage.setItem(PROJECT_KEY, name);
    for (const listener of projectListeners) listener();
  },
};

function onProject(listener: () => void): () => void {
  projectListeners.add(listener);
  return () => {
    projectListeners.delete(listener);
  };
}

export const useLastProject = (): string | undefined => useSyncExternalStore(onProject, lastProject.get);

/** Make this the current project while a page about it is shown. */
export function useVisitProject(name: string | undefined): void {
  useEffect(() => {
    if (name) lastProject.set(name);
  }, [name]);
}
