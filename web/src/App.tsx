import { useEffect, useState } from "react";
import { api } from "./api/client.ts";
import { useConnection, useLastProject, useResource, useVisitProject } from "./api/hooks.ts";
import { JobsProvider, useJobs } from "./api/jobs.tsx";
import { Empty } from "./components/Common.tsx";
import { Toasts } from "./components/Toasts.tsx";
import { plural } from "./lib/format.ts";
import { href, navigate, parseRoute, type ProjectTab, type Route, useHash } from "./router.ts";
import { chooseTheme, currentTheme } from "./theme.ts";
import { GroomStart, GroomView } from "./views/GroomView.tsx";
import { InboxView } from "./views/InboxView.tsx";
import { ItemView } from "./views/ItemView.tsx";
import { ProjectGraph, ProjectWork } from "./views/ProjectView.tsx";
import { RunView } from "./views/RunView.tsx";
import { RunsView } from "./views/RunsView.tsx";
import { ProjectSettings, SettingsView } from "./views/SettingsView.tsx";

const TAB_LABEL: Record<ProjectTab, string> = { work: "Work", graph: "Graph", groom: "Plan", settings: "Settings" };

export function App() {
  const hash = useHash();
  const route = parseRoute(hash);
  return (
    <JobsProvider>
      <div className="app">
        <TopBar route={route} />
        <main className={route.view === "session" || (route.view === "project" && route.tab === "graph") ? "main fill" : "main"}>
          <View key={viewKey(route)} route={route} />
        </main>
        <Toasts />
      </div>
    </JobsProvider>
  );
}

/** Another item, run or project is a fresh view; a changed filter is not. */
const viewKey = (route: Route): string =>
  [route.view, "id" in route ? route.id : "", route.view === "project" ? `${route.project}/${route.tab}` : ""].join(":");

function View({ route }: { route: Route }) {
  switch (route.view) {
    case "inbox":
      return <InboxView />;
    case "project":
      if (route.tab === "graph") return <ProjectGraph project={route.project} />;
      if (route.tab === "groom") return <GroomStart project={route.project} />;
      if (route.tab === "settings") return <ProjectSettings project={route.project} />;
      return <ProjectWork project={route.project} />;
    case "item":
      return <ItemView id={route.id} />;
    case "run":
      return <RunView id={route.id} />;
    case "session":
      return <GroomView id={route.id} />;
    case "runs":
      return <RunsView query={route.query} />;
    case "settings":
      return <SettingsView />;
    case "not-found":
      return (
        <Empty>
          <p>There is nothing at this address.</p>
          <a href={href.inbox()}>Go to the inbox</a>
        </Empty>
      );
  }
}

function TopBar({ route }: { route: Route }) {
  const { data: projects = [] } = useResource("projects", api.projects, (m) => m.type === "project-changed");
  const { data: inbox } = useResource("inbox", api.inbox, (m) => m.type === "item-changed");
  const { runs } = useJobs();
  const connection = useConnection();
  const [theme, setTheme] = useState(currentTheme);

  const routed = route.view === "project" ? route.project : undefined;
  useVisitProject(routed);
  const last = useLastProject();
  const project = routed ?? projects.find((p) => p.name === last)?.name ?? projects[0]?.name;

  const waiting = inbox ? inbox.approve.length + inbox.needsYou.length + inbox.review.length : 0;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) Loom` : "Loom";
  }, [waiting]);

  const tab = (label: React.ReactNode, to: string, active: boolean) => (
    <a className={active ? "tab active" : "tab"} href={to} aria-current={active ? "page" : undefined}>
      {label}
    </a>
  );

  return (
    <header className="topbar">
      <nav className="tabs" aria-label="Main">
        {tab(
          <>
            Inbox {waiting > 0 && <span className="count attention">{waiting}</span>}
          </>,
          href.inbox(),
          route.view === "inbox",
        )}
        {tab("Runs", href.runs(), route.view === "runs")}
      </nav>
      {project && (
        <>
          <span className="divider" />
          <select
            className="project-switch"
            aria-label="Project"
            value={project}
            onChange={(e) => navigate(href.project(e.target.value, route.view === "project" ? route.tab : "work"))}
          >
            {projects.map((p) => (
              <option key={p.name}>{p.name}</option>
            ))}
            {!projects.some((p) => p.name === project) && <option>{project}</option>}
          </select>
          <nav className="tabs" aria-label="Project">
            {(Object.keys(TAB_LABEL) as ProjectTab[]).map((name) => (
              <span key={name} className="tab-slot">
                {tab(TAB_LABEL[name], href.project(project, name), route.view === "project" && route.tab === name)}
              </span>
            ))}
          </nav>
        </>
      )}
      <span className="spacer" />
      {runs.size > 0 && (
        <a className="live-count" href={href.runs({ outcome: "running" })}>
          <span className="dot pulse" /> {plural(runs.size, "run")} active
        </a>
      )}
      {connection === "lost" && <span className="offline">Disconnected, retrying…</span>}
      <button
        className="icon-btn"
        aria-label={theme === "dark" ? "Use the light theme" : "Use the dark theme"}
        onClick={() => {
          const next = theme === "dark" ? "light" : "dark";
          chooseTheme(next);
          setTheme(next);
        }}
      >
        {theme === "dark" ? "☀" : "☾"}
      </button>
      <a className={route.view === "settings" ? "icon-btn active" : "icon-btn"} href={href.settings()} aria-label="Loom settings">
        ⚙
      </a>
    </header>
  );
}
