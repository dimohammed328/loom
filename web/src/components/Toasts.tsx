import { useSyncExternalStore } from "react";

interface Toast {
  id: number;
  tone: "error" | "info";
  text: string;
}

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function set(next: Toast[]): void {
  toasts = next;
  for (const listener of listeners) listener();
}

const dismiss = (id: number): void => set(toasts.filter((t) => t.id !== id));

export function toast(tone: Toast["tone"], text: string): void {
  const id = nextId++;
  set([...toasts.filter((t) => t.text !== text), { id, tone, text }].slice(-4));
  setTimeout(() => dismiss(id), tone === "error" ? 10_000 : 4000);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function Toasts() {
  const current = useSyncExternalStore(subscribe, () => toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {current.map(({ id, tone, text }) => (
        <div key={id} className={`toast ${tone}`}>
          <span>{text}</span>
          <button className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
