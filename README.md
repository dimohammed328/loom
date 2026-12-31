# loom

Loom plans software work as a small graph of items and drives coding agents
through it. You describe what you want in a planning chat, approve the plan
it proposes, and a driver program runs agents to implement, check, and
review each piece on its own branch, then opens pull requests. Every agent
call is recorded so the history can be audited and replayed.

It is a single TypeScript codebase on [Bun](https://bun.sh): a CLI, the
driver, and a local web UI.

## Concepts

- **Project**: a repository loom works on. Loom keeps everything about it in
  its own data directory and never writes into the repository.
- **Story**: one coherent change that one agent implements in one session.
  It has acceptance criteria (shell commands the driver runs, and statements
  a validator agent judges) and, optionally, task guidance from the planner.
- **Epic**: an optional group of stories that ship together on an
  integration branch.
- **Status**: `draft` → `ready` → `running` → `done`. Work that needs you
  (a plan to approve, a run that gave up, a pull request awaiting merge)
  sits in `needs-you` and shows in the inbox.
- **Roles**: planner, worker, validator, resolver, auditor. Each role has a
  profile (backend, model, effort, prompt) that can be overridden per
  project, per item, or per run.
- **Run log**: every run, agent call, check, verdict, and transcript, stored
  as files and queryable with SQL.

`docs/DESIGN.md` describes the design in full.

## Requirements

- [Bun](https://bun.sh) 1.3 or later
- `git`, and the GitHub CLI `gh` (signed in) for pull requests
- Claude Code signed in with a Claude plan (`claude`, then `/login`)

## Install

```bash
git clone git@github.com:dimohammed328/loom.git
cd loom
bun install
bun link            # puts `loom` on your PATH
loom init           # creates the data directory
loom doctor         # checks the setup
```

Loom's data lives in `$LOOM_DIR`, defaulting to `~/.local/share/loom`. It is
a git repository; give it a private remote to back it up and to move
between machines:

```bash
cd ~/.local/share/loom
git remote add origin <your private repo>
```

On another machine, clone that repository to `~/.local/share/loom`, install
loom as above, and run `loom project add` inside each project checkout.

## Quick start

```bash
cd ~/code/my-project
loom project add                              # register this repo
loom project check add test "bun test"        # a check every story must pass

loom serve                                    # open http://127.0.0.1:4317
```

In the web UI: start a planning chat, review and edit the proposed plan,
approve it, and run it. The same flow from the terminal:

```bash
loom groom "add rate limiting to the API"     # plan with an interactive agent
loom inbox                                    # see the drafts it created
loom approve <id> --all-children
loom run                                      # run everything that is ready
loom inbox                                    # pull requests awaiting merge
```

## Commands

| Command | Purpose |
|---|---|
| `loom init`, `loom doctor` | Set up and check the installation |
| `loom project add / list / show`, `loom project check add / rm`, `loom context` | Manage projects, their checks, and standing notes for agents |
| `loom groom [text]` | Plan work in an interactive session |
| `loom apply <plan.json>` | Create draft items from a plan document |
| `loom list`, `show`, `tree`, `ready`, `inbox` | Inspect items |
| `loom approve`, `drop`, `retry`, `done`, `note`, `edit` | Act on items |
| `loom run [id] [--set key=value] [--recipe name]` | Run one item, or everything ready |
| `loom runs`, `loom runs show <run>`, `loom runs sql "<select>"` | Inspect the run log |
| `loom outcomes` | Record what happened to pull requests after their runs |
| `loom audit` | Have an auditor agent investigate the run history |
| `loom eval <run> --set key=value` | Replay a finished run under a different configuration and compare |
| `loom serve` | Start the web UI |

Read commands accept `--json`.

## Configuration

Defaults can be overridden in `$LOOM_DIR/config.toml`, in a project's
`project.toml` under `[overrides]`, on an item, or for one run with `--set`:

```toml
# $LOOM_DIR/config.toml
[roles.worker]
model = "claude-sonnet-5-6"
effort = "medium"

[roles.validator]
model = "claude-opus-5-6"

[run]
recipe = "default"      # default | quick | best-of-n
concurrency = 3
maxFixRounds = 2
```

```bash
loom run <id> --set roles.worker.model=claude-opus-5-6 --set run.recipe=quick
```

Prompt templates live in `prompts/`; a file with the same name in
`$LOOM_DIR/prompts/` overrides the packaged one.

## Development

```bash
bun test              # all tests
bun run typecheck     # server/CLI and web
bun run serve         # web UI with hot reload
```
