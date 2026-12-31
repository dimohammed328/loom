# CLAUDE.md

Loom is a personal tool that plans software work as a graph of items and
drives coding agents through it. One TypeScript codebase on
Bun: CLI, driver, local web UI.

Read `docs/DESIGN.md` before changing anything: it defines the store layout,
each module's responsibilities and exports, and the rules that hold
everywhere. Shared types are in `src/core/types.ts`.

## Commands

| Task | Command |
|---|---|
| Install deps | `bun install` |
| Run all tests | `bun test` |
| Run one module's tests | `bun test src/store` |
| Type-check | `bun run typecheck` |
| Run the CLI | `bun run loom <command>` (use `LOOM_DIR=/tmp/x` for scratch data) |
| Start the web UI | `bun run serve` |

## Layout

```
src/core/     shared types (contracts)
src/store/    file-backed items, projects, dependency graph, plan apply
src/config/   config layers, --set parsing, prompt templates
src/agents/   backends behind one adapter interface: claude, fake
src/runlog/   run records, transcripts, SQL queries
src/driver/   git/worktrees, checks, recipes, story and epic runs
src/audit/    outcomes, audit, eval replay, doctor
src/cli/      commander CLI
src/server/   Bun.serve REST + WebSocket
src/app.ts    wires everything into an App
prompts/      packaged prompt templates (markdown)
web/          React frontend; web/reference/ is a design handoff, never delete it
docs/         DESIGN.md
```

## Conventions

- Strict TypeScript, ES modules, relative imports with `.ts` extensions.
- Tests are colocated `*.test.ts` using `bun:test`. Use temp directories
  (`fs.mkdtemp` under `os.tmpdir()`), never the real `$LOOM_DIR`, and never
  call a real agent backend in tests; use `FakeBackend`.
- Throw `LoomError(code, message)` for expected failures.
- Do not add dependencies without a clear need.
- Loom has one user and no compatibility obligations: change names, formats,
  and schemas cleanly, with no shims or migrations.
- Docs and READMEs describe the project as it is now. Do not write history,
  migration notes, or design-discussion context into them.
- Loom must never write into a repository it works on, and nothing it pushes
  (branch names, commits, PR text) may mention loom or item ids.
- Changing a contract in `src/core/types.ts` affects every module. Prefer
  additive changes and update `docs/DESIGN.md` in the same change.
