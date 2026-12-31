import { type ButtonHTMLAttributes, type ReactNode, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ago } from "../lib/format.ts";

export function Button({
  kind = "plain",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "plain" | "primary" | "quiet" | "danger" }) {
  return <button type="button" className={`btn ${kind} ${className}`} {...props} />;
}

/** Asks for a second click, in place, before doing something that is hard to undo. */
export function ConfirmButton({
  children,
  confirm,
  onConfirm,
  disabled,
}: {
  children: ReactNode;
  confirm: string;
  onConfirm: () => void;
  disabled?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <Button
      kind={armed ? "danger" : "quiet"}
      disabled={disabled}
      onBlur={() => setArmed(false)}
      onClick={() => {
        if (armed) onConfirm();
        setArmed(!armed);
      }}
    >
      {armed ? confirm : children}
    </Button>
  );
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" /> }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

/** Stands in for data that is loading or could not be loaded. */
export function Pending({ error, what }: { error?: Error; what: string }) {
  return error ? (
    <div className="empty error" role="alert">
      <p>
        Could not load {what}: {error.message}
      </p>
    </div>
  ) : (
    <div className="empty loading">Loading {what}…</div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Section({ title, count, actions, children }: {
  title: string;
  count?: number;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="section">
      <header className="section-head">
        <h2>{title}</h2>
        {count !== undefined && <span className="count">{count}</span>}
        <span className="spacer" />
        {actions}
      </header>
      {children}
    </section>
  );
}

export const Time = ({ at }: { at: string }) => (
  <time dateTime={at} title={new Date(at).toLocaleString()}>
    {ago(at)}
  </time>
);

/** A disclosure that renders its content only once opened. */
export function Details({ summary, children, className = "" }: {
  summary: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className={`details ${className}`} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{summary}</summary>
      {open && <div className="details-body">{children}</div>}
    </details>
  );
}

/** A textarea that grows with its content. */
export function AutoTextarea({ value, onChange, minRows = 2, ...props }: {
  value: string;
  onChange: (value: string) => void;
  minRows?: number;
} & Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const area = ref.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight + 2}px`;
  }, [value]);
  return <textarea ref={ref} rows={minRows} value={value} onChange={(e) => onChange(e.target.value)} {...props} />;
}

export function PrLink({ url }: { url: string }) {
  const number = /\/pull\/(\d+)/.exec(url)?.[1];
  // The URL is data from a file; only web links are followed.
  if (!/^https?:\/\//.test(url)) return <span className="mono">{url}</span>;
  return (
    <a className="pr-link" href={url} target="_blank" rel="noreferrer">
      {number ? `PR #${number}` : "Pull request"} ↗
    </a>
  );
}
