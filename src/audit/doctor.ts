/** Checks that this machine is set up to run loom. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, loadUserConfig, mergeConfig } from "../config/index.ts";
import { type App, type BackendName, type Config, type Project, ROLES } from "../core/types.ts";
import { normalizeRemote } from "../store/index.ts";
import { exec as defaultExec, type ExecRunner } from "./exec.ts";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

const API_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const message = (error: unknown) => oneLine(error instanceof Error ? error.message : String(error));
const pass = (name: string, detail: string): DoctorCheck => ({ name, ok: true, detail });
const fail = (name: string, detail: string, fix?: string): DoctorCheck => ({ name, ok: false, detail, fix });

async function tools(exec: ExecRunner): Promise<DoctorCheck[]> {
  const git = await exec(["git", "--version"]);
  const checks = [
    git.code === 0 ? pass("git", oneLine(git.stdout)) : fail("git", "git is not available", "install git"),
  ];
  const gh = await exec(["gh", "--version"]);
  if (gh.code !== 0) {
    checks.push(fail("gh", "the GitHub CLI is not available", "install gh, then `gh auth login`"));
    return checks;
  }
  const auth = await exec(["gh", "auth", "status"]);
  checks.push(
    auth.code === 0
      ? pass("gh", "installed and signed in")
      : fail("gh", `not signed in: ${oneLine(auth.stderr || auth.stdout)}`, "gh auth login"),
  );
  return checks;
}

/** Backends named by any role in the user config, a project's, or an unfinished item's. */
async function usedBackends(app: App, projects: Project[], base: Config): Promise<Set<BackendName>> {
  const used = new Set<BackendName>();
  const add = (config: Config) => ROLES.forEach((role) => used.add(config.roles[role].backend));
  const tryAdd = async (itemId: string | undefined, project: string) => {
    try {
      add(await app.resolveConfig(itemId, project));
    } catch {
      // Reported by the config or project check.
    }
  };
  add(base);
  for (const project of projects) await tryAdd(undefined, project.name);
  try {
    for (const item of await app.store.listItems()) {
      if (item.overrides && item.status !== "done" && item.status !== "dropped") await tryAdd(item.id, item.project);
    }
  } catch {
    // An unreadable item is not a backend problem.
  }
  return used;
}

async function backendCheck(app: App, name: BackendName): Promise<DoctorCheck> {
  const label = `backend ${name}`;
  try {
    const result = await app.backends[name].check();
    const detail = oneLine([result.version, result.detail].filter(Boolean).join(" — "));
    return result.ok ? pass(label, detail) : fail(label, detail, `install and sign in to ${name}`);
  } catch (error) {
    return fail(label, message(error), `install and sign in to ${name}`);
  }
}

function envChecks(env: Record<string, string | undefined>): DoctorCheck[] {
  return API_KEYS.map((key) =>
    env[key]
      ? fail(key, "set: agents would be billed to this API key instead of the signed-in plan", `unset ${key}`)
      : pass(key, "unset"),
  );
}

async function storeChecks(root: string, exec: ExecRunner): Promise<DoctorCheck[]> {
  const names = ["store repository", "store remote", "store changes", "store sync"] as const;
  const git = (...args: string[]) => exec(["git", ...args], { cwd: root });
  // Only a .git of its own counts: the store may sit inside some other repo.
  if (!existsSync(join(root, ".git"))) {
    return names.map((name) => fail(name, `${root} is not a git repository`, "loom init"));
  }
  const checks = [pass(names[0], root)];

  const remotes = (await git("remote")).stdout.split("\n").filter(Boolean);
  checks.push(
    remotes.length
      ? pass(names[1], remotes.join(", "))
      : fail(names[1], "no remote, so the history is not backed up", `git -C ${root} remote add origin <private-url>`),
  );

  const status = await git("status", "--porcelain");
  const changed = status.stdout.split("\n").filter(Boolean).length;
  checks.push(
    status.code !== 0
      ? fail(names[2], `git status failed: ${oneLine(status.stderr)}`)
      : changed
        ? fail(names[2], `${changed} uncommitted change(s)`, `git -C ${root} add -A && git -C ${root} commit -m sync`)
        : pass(names[2], "nothing uncommitted"),
  );

  if (!remotes.length) {
    checks.push(fail(names[3], "no remote to compare with", "add a remote and push"));
    return checks;
  }
  const fetch = await git("fetch", "--quiet");
  const counts = await git("rev-list", "--left-right", "--count", "@{upstream}...HEAD");
  const [behind = 0, ahead = 0] = counts.stdout.trim().split(/\s+/).map(Number);
  if (counts.code !== 0) {
    checks.push(fail(names[3], "the current branch has no upstream", `git -C ${root} push -u ${remotes[0]} HEAD`));
  } else if (behind || ahead) {
    const fix = [behind && `git -C ${root} pull --rebase`, ahead && `git -C ${root} push`].filter(Boolean).join(" && ");
    checks.push(fail(names[3], `${behind} behind, ${ahead} ahead of upstream`, fix));
  } else if (fetch.code !== 0) {
    checks.push(fail(names[3], `could not fetch: ${oneLine(fetch.stderr)}`, "check the remote URL and network"));
  } else {
    checks.push(pass(names[3], "up to date with upstream"));
  }
  return checks;
}

async function projectCheck(app: App, project: Project, exec: ExecRunner): Promise<DoctorCheck> {
  const name = `project ${project.name}`;
  const record = `run \`loom project add ${project.name}\` inside the repository`;
  try {
    await app.resolveConfig(undefined, project.name);
    const checkout = await app.store.getCheckout(project.name);
    if (!checkout) return fail(name, "no checkout recorded on this machine", record);
    if (!existsSync(checkout)) return fail(name, `checkout ${checkout} does not exist`, record);
    const origin = await exec(["git", "remote", "get-url", "origin"], { cwd: checkout });
    if (origin.code !== 0) return fail(name, `checkout ${checkout} has no origin remote`, `git remote add origin ${project.repo}`);
    if (normalizeRemote(origin.stdout) !== normalizeRemote(project.repo)) {
      return fail(name, `origin of ${checkout} is ${oneLine(origin.stdout)}, expected ${project.repo}`, record);
    }
    return pass(name, checkout);
  } catch (error) {
    return fail(name, message(error), "fix the project's settings");
  }
}

export async function doctor(
  app: App,
  deps: { exec?: ExecRunner; env?: Record<string, string | undefined> } = {},
): Promise<DoctorCheck[]> {
  const exec = deps.exec ?? defaultExec;
  const root = app.store.root;

  let base = DEFAULT_CONFIG;
  let configCheck: DoctorCheck;
  try {
    base = mergeConfig([
      { source: "defaults", values: DEFAULT_CONFIG },
      { source: "user", values: await loadUserConfig(root) },
    ]);
    configCheck = pass("config", "valid");
  } catch (error) {
    configCheck = fail("config", message(error), `edit ${join(root, "config.toml")}`);
  }

  let projects: Project[] = [];
  const unreadable: DoctorCheck[] = [];
  try {
    projects = await app.store.listProjects();
  } catch (error) {
    unreadable.push(fail("projects", message(error), "fix the file named above"));
  }

  const checks = await tools(exec);
  for (const name of await usedBackends(app, projects, base)) checks.push(await backendCheck(app, name));
  checks.push(...envChecks(deps.env ?? process.env));
  checks.push(...(await storeChecks(root, exec)));
  checks.push(...unreadable);
  for (const project of projects) checks.push(await projectCheck(app, project, exec));
  checks.push(configCheck);
  return checks;
}
