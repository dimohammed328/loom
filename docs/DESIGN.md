# Loom design

Loom is a personal tool that plans software work as a small graph of items and
drives coding agents through it programmatically. One
TypeScript codebase on Bun serves the CLI, the driver, and a local web UI.

The contracts every module shares are in `src/core/types.ts`. This document
says what each module does and which behaviours are fixed.

## Rules that hold everywhere

1. **Nothing in the project repo.** Loom never creates or edits a file in a
   repository it works on, other than the code changes agents make for the
   work itself. No `.loom/`, no config, no instruction files. Loom never
   puts its own name or an item id into a branch name, commit message, or PR
   text: everything it generates is built from item titles and bodies, and
   agents are never shown item ids. It does not scrub or rewrite what agents
   or the user wrote.
2. **Files are the only state.** Everything lives under `$LOOM_DIR`
   (`$LOOM_DIR` → `$XDG_DATA_HOME/loom` → `~/.local/share/loom`). There is no
   persistent index. Queries load files into memory.
3. **The driver owns status.** Agents never change item status. Only the
   driver, `loom approve`, and `loom drop` do.
4. **Every agent call is recorded.** No backend is called except through
   `invokeRole` in `src/driver/invoke.ts`, which writes an invocation record.
5. **Vendor-neutral roles.** Every agent call goes through the `Backend`
   interface, and prompts are plain text plus a JSON output schema. Nothing
   outside `src/agents/` may depend on a vendor's SDK or assume a
   vendor-specific feature, so another backend can be added by implementing
   `Backend` and registering it.
6. **No compatibility obligations.** Loom has one user. Formats and names
   change cleanly, with no shims or migrations.

## Store layout

```
$LOOM_DIR/                      a git repo; the user gives it a private remote
  .gitignore                    worktrees/, local.toml
  config.toml                   user-level config overrides (optional)
  local.toml                    machine-local: [checkouts] <project> = "/abs/path"
  prompts/<name>.md             optional overrides of packaged prompt templates
  projects/<project>/
    project.toml                repo, default_branch, [[checks]], [overrides]
    context.md                  standing notes injected into agent prompts
    items/<id>.md               epic or story: YAML frontmatter + markdown body
    runs/<run-id>/
      run.json                  RunRecord
      events.jsonl              RunEvent per line
      transcripts/<invocation-id>.jsonl.gz
  worktrees/<project>/<item-id>/   git worktrees (ignored)
```

Item files use `yaml` frontmatter with snake_case keys (`depends_on`,
`needs_you`, `pr_url`, `created_at`, `updated_at`); the in-memory `Item` uses
camelCase. Empty arrays and absent optionals are omitted from the file. Key
order is fixed: id, project, type, title, status, parent, depends_on,
needs_you, branch, pr_url, overrides, criteria, tasks, notes, created_at,
updated_at.

Run ids are `<UTC yyyymmdd-hhmmss>-<4 random chars>` so directories sort by
time. Invocation ids are `<seq>-<role>` (e.g. `3-validator`).

## Item model

- `project` → optional `epic` → `story`. Stories may sit directly under a
  project. Tasks are optional guidance inside a story, not tracked.
- Dependencies: story → story (same or different epic, same project) and
  epic → epic. Cycles are rejected.
- Status machine: `draft` → `ready` → `running` → `done`, with `needs-you`
  reachable from `running` and returning to `ready` when the user resolves
  it, and `dropped` from anywhere. Only `done` satisfies a dependency.
- `done` means the work is in the default branch (or, for a story inside an
  epic, merged into the epic's integration branch). A standalone story or an
  epic whose work has been published for review is `needs-you` with reason
  `review` until its pull request is merged; `loom outcomes` (and the server,
  periodically) marks it `done` when that happens, and `loom done <id>` does
  so by hand. With `git.finalize = "none"` there is nothing to wait for and
  the item is `done` when the run passes.
- Retrying an item that is in review continues on the same branch with the
  user's notes as fix instructions and pushes to the same pull request.
- `ready()` returns stories that are `ready`, have all dependencies `done`,
  and whose parent epic (if any) is `ready` or `running`; and epics that are
  `ready` with dependencies `done`.

## Modules

Each module exports its public surface from `index.ts`. Tests are colocated
`*.test.ts` files run by `bun test`.

### `src/core/`
`types.ts` only. No logic beyond `LoomError`.

### `src/store/` — exports `openStore(root?: string): Store`, `resolveLoomDir()`, `initStore(root)`, `normalizeRemote(url)`, `newId()`, `slugify(title)`
File-backed `Store`. `initStore` creates the directory, `.gitignore`, and runs
`git init` if not already a repo. Writes are atomic. `normalizeRemote` maps
`git@github.com:a/b.git`, `https://github.com/a/b`, and `ssh://git@github.com/a/b.git`
to `github.com/a/b`. `apply` validates the whole plan, collects every error,
and writes nothing unless the plan is valid.

### `src/config/` — exports `DEFAULT_CONFIG`, `loadUserConfig(root)`, `fromToml(table, source)`, `mergeConfig(layers)`, `parseSet(pairs: string[])`, `validateConfig(config, layers?)`, `openPrompts(root, packagedDir?)`, `renderTemplate(source, vars)`
TOML via `Bun.TOML.parse`. Config keys are camelCase everywhere they appear
(`config.toml`, a project's `[overrides]`, an item's `overrides`), identical
to the `Config` type and to `--set` paths. `mergeConfig` deep-merges layers in order and
returns a full `Config`; `validateConfig` throws `LoomError("config")` naming
the offending key and layer. `parseSet(["roles.worker.model=gpt-x"])` builds a
`DeepPartial<Config>`, coercing numbers and booleans. Prompt templates use
`{{name}}` substitution only; a variable the template uses but the caller did
not supply is an error, extra supplied variables are ignored.

Defaults:

| Role | backend | model | effort | timeout |
|---|---|---|---|---|
| planner | claude | claude-opus-5-6 | high | 60 |
| worker | claude | claude-sonnet-5-6 | medium | 90 |
| validator | claude | claude-opus-5-6 | medium | 30 |
| resolver | claude | claude-opus-5-6 | high | 30 |
| auditor | claude | claude-opus-5-6 | high | 60 |

`run`: recipe `default`, concurrency 3, maxFixRounds 2, bestOf 3.
`plan.detail`: `auto`. `git`: branchTemplate `{slug}`, finalize `pr`,
draftPr `false`.

### `src/agents/` — exports `createBackends(): Record<BackendName, Backend>`, `FakeBackend`
- **claude**: `@anthropic-ai/claude-agent-sdk`, which bundles its CLI.
  Uses the signed-in plan: API-key variables are removed from the child
  environment and a run that reports API-key auth is stopped. Loads user
  settings and the project's `CLAUDE.md` (and `AGENTS.md`), but never the
  project's `.claude/settings.json` hooks, local settings, or `.mcp.json`,
  and no MCP servers other than host tools. Shell commands run in the SDK's
  OS sandbox. `access: "write"` can write inside `cwd`, the temp directory,
  and package caches. `access: "read-only"` can read, search, and run
  commands, with only the temp directory writable (so `git log` and
  `git diff` work, and nothing in the checkout or its git directory can
  change). Supports structured output, host
  tools (as an in-process MCP server), questions, and text deltas.
- **fake**: scripted results for tests. `new FakeBackend(script)` where the
  script maps a role (and attempt) to an `AgentResult` or a function that may
  also touch the filesystem in `cwd` (to simulate edits and commits).
- All backends: honour `signal`, enforce `profile.timeoutMinutes`, classify
  errors into `AgentErrorKind` (usage/rate limit → `usage-limit`), forward
  every raw message to `onRaw`, and report `backendVersion`. `Usage` covers
  one call only (resumed sessions are reported net of earlier calls) and
  `inputTokens` excludes cached tokens.

### `src/runlog/` — exports `openRunLog(store: Store): RunLog`
JSONL-backed. `query` builds an in-memory `bun:sqlite` database on each call
with tables:

- `runs(id, kind, project, item_id, recipe, eval_of, label, started_at, ended_at, outcome, base_sha, head_sha, branch, pr_url, config_json)`
- `invocations(id, run_id, seq, role, attempt, backend, model, effort, prompt_template, prompt_hash, ok, error_kind, input_tokens, output_tokens, cost_usd, duration_ms, files, insertions, deletions, started_at)`
- `checks(run_id, seq, name, command, exit_code, duration_ms, at)`
- `verdicts(run_id, seq, item_id, criterion_id, status, evidence, by, at)`
- `statuses(run_id, seq, item_id, from_status, to_status, detail, at)`
- `outcomes(run_id, seq, kind, detail, at)`

Only `SELECT`/`WITH` statements are accepted.

### `src/driver/` — exports `createDriver(deps): Driver`, `invokeRole`, `markMerged`, `recipes`, `Git`
- `git.ts`: thin wrapper over the `git` and `gh` CLIs. Worktrees are created
  under `store.worktreesDir(project)/<item-id>` from a base ref. Branch name
  from `git.branchTemplate`; on collision append `-2`, `-3`, ….
- `checks.ts`: run project checks and command criteria in the worktree with a
  timeout; record a `CheckRecord` each; command criteria also produce a
  `VerdictRecord`.
- `invoke.ts`: `invokeRole(ctx, role, vars, opts)` renders the role's prompt,
  calls the backend, streams the transcript to the run directory, records the
  `InvocationRecord` with sha before/after and diff stat.
- `recipes/`: a recipe is `(ctx: RecipeContext) => Promise<RecipeResult>`.
  - `default`: worker → project checks + command criteria → (if green)
    validator on judged criteria → on any failure, worker fix round with
    the failures as fix notes (resuming the worker's session) → repeat up to
    `run.maxFixRounds` → otherwise `needs-you`.
  - `quick`: worker → checks + command criteria; no validator. Judged
    criteria stay `open`.
  - `best-of-n`: `run.bestOf` workers in separate worktrees; checks on each;
    the validator judges the green candidates and the best one becomes the
    item's branch.
- Story run: resolve config → create worktree from the base (default branch,
  or the epic's integration branch) → status `running` → recipe → on success
  land the work. A story in an epic is merged into the integration branch
  and becomes `done`. A standalone story is published per `git.finalize`
  (`pr`: push and open a pull request; `push`: push only) and goes to
  `needs-you`/`review` until merged; with `none` it becomes `done` on the
  local branch. Changes a worker leaves uncommitted are committed by the
  driver with the story title as the message.
- The validator runs with write access so it can run tests and builds; the
  driver resets its worktree afterwards if it changed anything.
- Epic run: create the integration branch from the default branch → loop:
  run every ready story up to `run.concurrency` → merge finished stories
  serially (`git merge --no-ff`, message `Merge: <story title>`) → on
  conflict, invoke the resolver in the story worktree after merging the
  integration branch into it, re-run checks, retry the merge once →
  when all stories are `done`, run project checks and the epic's criteria on
  the integration branch → publish per `git.finalize` as one pull request →
  epic in `review` (or `done` with `none`). A story that ends `needs-you`
  does not stop independent stories; the epic ends `needs-you` when nothing
  more can progress.
- `markMerged(deps, itemId)` moves an in-review item to `done`.
- A lock file per item under the project's worktrees directory stops the
  same item running twice, across processes. `drain` resumes items left
  `running` by a process that no longer exists.
- Resume: `run()` on an item already `running` re-opens its latest unfinished
  run, reuses the existing worktree and branch, and continues from the
  recorded events.
- A `usage-limit` error stops the run cleanly: item → `needs-you` with reason
  `usage-limit`; nothing is discarded.
- PR title is the item title; PR body is built from the item body and
  criteria. The remote and local repo are never given loom ids.

### `src/audit/` — exports `collectOutcomes`, `runAudit`, `runEval`, `doctor`
- `collectOutcomes(app, project?)`: for finished runs with a `prUrl`, use `gh`
  to record merged/closed state, review comments, and commits pushed to the
  branch after the run's `headSha`.
- `runAudit(app, project, opts)`: invoke the auditor role (read-only, cwd =
  `$LOOM_DIR`) with a host tool `query_runs(sql)` and `read_transcript(run,
  invocation)`; it returns findings, which are written to
  `projects/<p>/audits/<date>.md`.
- `runEval(app, runId, overrides)`: replay the run's item from its recorded
  `baseSha` in a scratch worktree with a different config, never pushing or
  finalizing; record a run of kind `eval`; score = criteria met + checks
  passed; return a side-by-side comparison with the original.
- `doctor(app)`: `git`, `gh`, each configured backend's `check()`,
  `ANTHROPIC_API_KEY` unset warning, store is a git repo
  with a remote and a clean/synced state, every project has a checkout.

### `src/app.ts` — exports `createApp(opts?): Promise<App>`
Wires store, config, prompts, backends, runlog, driver.

### `src/cli/` — `main.ts` (commander)
Every read command takes `--json`. Errors exit with `EXIT_CODES`.

```
loom init                               create/initialise $LOOM_DIR
loom project add [name] [--repo URL] [--default-branch B]   run inside the repo; records the checkout
loom project list | show <name>
loom project check add <name> <command> | rm <name>         (project inferred from cwd, or --project)
loom context [--edit]                   print or edit the project's context.md
loom apply <plan.json|->  [--dry-run]   create drafts from a plan
loom list [--status S] [--type T] [--project P] [--parent ID]
loom show <id>
loom tree [id]
loom ready
loom inbox
loom approve <id> [--all-children]      draft → ready (epic: also its stories)
loom drop <id>
loom retry <id>                         needs-you → ready
loom done <id>                          mark an item in review as merged
loom note <id> <text>
loom edit <id>                          open the item file in $EDITOR
loom groom [text]                       interactive planning session in the terminal
loom run [id] [--set k=v]... [--recipe R]   run one item, or drain the ready queue
loom runs [--item ID] [--json]  |  loom runs show <run-id>  |  loom runs sql "<select…>"
loom outcomes                           refresh late outcomes
loom audit [--project P]
loom eval <run-id> --set k=v...
loom doctor
loom serve [--port 4317]                web UI + driver host
```

`loom groom` launches the interactive `claude` CLI in the current repo with
the `planner` prompt appended to its system prompt and the planner role's
model and effort. The planner's `delivery` variable tells it how to hand the
plan over: by running `loom apply -` in the terminal, or by calling the
`propose_plan` tool in the web chat. `src/planning.ts` builds the planner's
variables for both.

### `src/server/` and `web/`
`Bun.serve` on localhost. REST for store and run-log reads and item actions;
WebSocket for live driver events and grooming chat. Grooming chat: the server
runs the planner role through the backend with a `propose_plan` host tool;
text deltas, questions, and plan proposals stream to the browser; approving a
proposal calls `store.apply` then marks items ready. The driver runs inside
the server process so runs survive closing a terminal.

Web views: inbox, project board (epics/stories by status, dependency graph),
item detail (criteria, tasks, notes, runs), run detail (timeline of
invocations/checks/verdicts with transcripts), grooming chat with an editable
plan panel, and a config view.

## Prompt variables

| Template | Variables |
|---|---|
| `worker` | `title`, `body`, `criteria`, `tasks`, `context`, `checks`, `epic` |
| `worker-fix` | `fix_notes`, `criteria` |
| `validator` | `title`, `body`, `criteria`, `diff_base`, `context`, `worker_summary` |
| `resolver` | `title`, `body`, `integration_branch`, `conflicts`, `context` |
| `planner` | `project`, `context`, `checks`, `plan_detail`, `plan_schema`, `existing_items`, `delivery` |
| `auditor` | `project`, `schema`, `focus` |

List-valued variables are pre-rendered to markdown by the caller; an empty
list renders as `(none)`.
