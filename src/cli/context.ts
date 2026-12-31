/** What every command shares: injected I/O, the app, and current-project resolution. */
import { resolve } from "node:path";
import type { Command } from "commander";
import { createApp } from "../app.ts";
import {
  LoomError,
  type AgentEvent,
  type App,
  type Config,
  type DeepPartial,
  type DriverEvent,
  type Item,
  type Project,
} from "../core/types.ts";
import type { AuditorReport } from "../core/schemas.ts";
import type { EvalComparison } from "../audit/index.ts";
import { gitOutput } from "./git.ts";

/** The agreed surface of src/audit, loaded on demand. */
export interface AuditModule {
  collectOutcomes(app: App, project?: string): Promise<{ runId: string; added: number; markedDone?: string }[]>;
  runAudit(
    app: App,
    project: string,
    opts?: { focus?: string; overrides?: DeepPartial<Config>; onEvent?: (e: AgentEvent) => void },
  ): Promise<{ runId: string; path: string; report: AuditorReport }>;
  runEval(
    app: App,
    runId: string,
    overrides: DeepPartial<Config>,
    opts?: { onEvent?: (e: DriverEvent) => void },
  ): Promise<EvalComparison>;
  formatEvalComparison(comparison: EvalComparison): string;
  doctor(app: App): Promise<{ name: string; ok: boolean; detail: string; fix?: string }[]>;
}

/** The agreed surface of src/server, loaded on demand. */
export interface ServerModule {
  startServer(app: App, opts: { port: number }): Promise<{ url: string; stop(): Promise<void> }>;
}

export type MarkMerged = (app: App, itemId: string) => Promise<Item>;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd?: string;
  env?: Record<string, string | undefined>;
  readStdin?(): Promise<string>;
  /** A pre-built app; when absent one is created from --root. */
  app?: App;
  audit?: AuditModule;
  server?: ServerModule;
  markMerged?: MarkMerged;
  /** Run a program attached to the terminal; resolves to its exit code. */
  spawnInteractive?(command: string[], opts: { cwd: string; env: Record<string, string | undefined> }): Promise<number>;
  /** Subscribe to Ctrl-C; returns the unsubscribe function. */
  onSigint?(handler: () => void): () => void;
  /** Leave immediately (second Ctrl-C). */
  exit?(code: number): void;
  /** Resolves when `serve` should stop. */
  waitForShutdown?(): Promise<void>;
}

export class Context {
  exitCode = 0;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  private built?: Promise<App>;

  constructor(readonly io: CliIo) {
    this.cwd = io.cwd ?? process.cwd();
    this.env = io.env ?? process.env;
  }

  print(line = ""): void {
    this.io.stdout(`${line}\n`);
  }

  warn(line: string): void {
    this.io.stderr(`${line}\n`);
  }

  json(value: unknown): void {
    this.print(JSON.stringify(value, null, 2));
  }

  /** The --root value, resolved against the invocation directory. */
  root(command: Command): string | undefined {
    const root = command.optsWithGlobals().root as string | undefined;
    return root === undefined ? undefined : resolve(this.cwd, root);
  }

  app(command: Command): Promise<App> {
    if (this.io.app) return Promise.resolve(this.io.app);
    return (this.built ??= createApp({ root: this.root(command) }));
  }

  async audit(): Promise<AuditModule> {
    return this.io.audit ?? ((await import("../audit/index.ts")));
  }

  async server(): Promise<ServerModule> {
    return this.io.server ?? ((await import("../server/index.ts")));
  }

  async markMerged(): Promise<MarkMerged> {
    return this.io.markMerged ?? (await import("../driver/index.ts")).markMerged;
  }

  async requireProject(app: App, name: string): Promise<Project> {
    const project = await app.store.getProject(name);
    if (!project) throw new LoomError("not-found", `no project named "${name}"`);
    return project;
  }

  /** --project if given, else the project whose repo is cwd's origin remote. */
  async currentProject(app: App, explicit?: string): Promise<Project> {
    if (explicit !== undefined) return this.requireProject(app, explicit);
    const remote = gitOutput(["remote", "get-url", "origin"], this.cwd, this.env);
    const project = remote === undefined ? undefined : await app.store.projectForRemote(remote);
    if (project) return project;
    const why = remote === undefined ? `no "origin" remote in ${this.cwd}` : `no project for ${remote}`;
    throw new LoomError("not-found", `${why}; run \`loom project add\` inside the repo, or pass --project`);
  }

  /** Open $VISUAL / $EDITOR on a file and wait for it. */
  async edit(path: string): Promise<void> {
    const editor = this.env.VISUAL || this.env.EDITOR;
    if (!editor) throw new LoomError("config", "set $EDITOR to edit files");
    // Through the shell so that `EDITOR="code -w"` works; the path is passed as an argument.
    const code = await this.spawn(["sh", "-c", `${editor} "$1"`, "sh", path], this.env);
    if (code !== 0) throw new LoomError("invalid", `editor exited with status ${code}`);
  }

  spawn(command: string[], env: Record<string, string | undefined>): Promise<number> {
    if (this.io.spawnInteractive) return this.io.spawnInteractive(command, { cwd: this.cwd, env });
    const child = Bun.spawn(command, { cwd: this.cwd, env, stdio: ["inherit", "inherit", "inherit"] });
    return child.exited;
  }
}
