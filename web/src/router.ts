/** Routes live in the URL hash, so the server only ever serves one page. */
import { useSyncExternalStore } from "react";

export type ProjectTab = "work" | "graph" | "groom" | "settings";

export type Route =
  | { view: "inbox" }
  | { view: "project"; project: string; tab: ProjectTab }
  | { view: "item"; id: string }
  | { view: "run"; id: string }
  | { view: "session"; id: string }
  | { view: "runs"; query: Record<string, string> }
  | { view: "settings" }
  | { view: "not-found" };

const TABS: readonly ProjectTab[] = ["work", "graph", "groom", "settings"];

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function parseRoute(hash: string): Route {
  const [path = "", search = ""] = hash.replace(/^#/, "").split("?", 2);
  const [head, name, tab, ...rest] = path.split("/").filter(Boolean).map(decode);
  if (rest.length) return { view: "not-found" };
  if (head === undefined) return { view: "inbox" };
  if (head === "p" && name) {
    const found = TABS.find((t) => t === (tab ?? "work"));
    return found ? { view: "project", project: name, tab: found } : { view: "not-found" };
  }
  if (tab !== undefined) return { view: "not-found" };
  if (head === "item" && name) return { view: "item", id: name };
  if (head === "run" && name) return { view: "run", id: name };
  if (head === "session" && name) return { view: "session", id: name };
  if (name !== undefined) return { view: "not-found" };
  if (head === "runs") return { view: "runs", query: Object.fromEntries(new URLSearchParams(search)) };
  if (head === "settings") return { view: "settings" };
  return { view: "not-found" };
}

const e = encodeURIComponent;

export const href = {
  inbox: () => "#/",
  project: (name: string, tab: ProjectTab = "work") => `#/p/${e(name)}${tab === "work" ? "" : `/${tab}`}`,
  item: (id: string) => `#/item/${e(id)}`,
  run: (id: string) => `#/run/${e(id)}`,
  session: (id: string) => `#/session/${e(id)}`,
  runs: (query: Record<string, string | undefined> = {}) => {
    const entries = Object.entries(query).filter((pair): pair is [string, string] => Boolean(pair[1]));
    return `#/runs${entries.length ? `?${new URLSearchParams(entries)}` : ""}`;
  },
  settings: () => "#/settings",
};

export function navigate(to: string): void {
  location.hash = to;
}

function subscribe(onChange: () => void): () => void {
  addEventListener("hashchange", onChange);
  return () => removeEventListener("hashchange", onChange);
}

export const useHash = (): string => useSyncExternalStore(subscribe, () => location.hash);
