/** The run-log tables as shown to the auditor. A test holds this to src/runlog/query.ts. */
export const RUNLOG_SCHEMA_DOC = `Timestamps are ISO-8601 UTC strings. \`run_id\` joins every table to \`runs.id\`; \`seq\` orders events within a run.

- \`runs(id, kind, project, item_id, recipe, eval_of, label, started_at, ended_at, outcome, base_sha, head_sha, branch, pr_url, config_json)\`
  One row per run. \`kind\`: run, eval, groom, audit. \`outcome\`: running, done, needs-you, failed, aborted. \`eval_of\` is the replayed run's id. \`config_json\` is the resolved config (use \`json_extract\`).
- \`invocations(id, run_id, seq, role, attempt, backend, model, effort, prompt_template, prompt_hash, ok, error_kind, input_tokens, output_tokens, cost_usd, duration_ms, files, insertions, deletions, started_at)\`
  One row per agent call. \`role\`: planner, worker, validator, resolver, auditor. \`ok\` is 0 or 1. \`id\` is unique only within its run, and is the \`invocation_id\` for \`read_transcript\`.
- \`checks(run_id, seq, name, command, exit_code, duration_ms, at)\`
  Commands the driver ran. \`name\` is a project check name or \`criterion:<id>\`.
- \`verdicts(run_id, seq, item_id, criterion_id, status, evidence, by, at)\`
  \`status\`: met, unmet. \`by\`: check, validator. \`by\` is an SQL keyword, so quote it: \`"by"\`.
- \`statuses(run_id, seq, item_id, from_status, to_status, detail, at)\`
  Item status changes.
- \`outcomes(run_id, seq, kind, detail, at)\`
  What happened afterwards. \`kind\`: pr-merged, pr-closed, review-comment, followup-commit, revert.`;
