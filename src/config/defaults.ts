import type { Config, Effort, RoleName, RoleProfile } from "../core/types.ts";

function role(name: RoleName, model: string, effort: Effort, timeoutMinutes: number): RoleProfile {
  return { backend: "claude", model, effort, prompt: name, timeoutMinutes };
}

/** The defaults table in docs/DESIGN.md. Also the source of truth for the Config shape. */
export const DEFAULT_CONFIG: Config = {
  roles: {
    planner: role("planner", "claude-opus-5-6", "high", 60),
    worker: role("worker", "claude-sonnet-5-6", "medium", 90),
    validator: role("validator", "claude-opus-5-6", "medium", 30),
    resolver: role("resolver", "claude-opus-5-6", "high", 30),
    auditor: role("auditor", "claude-opus-5-6", "high", 60),
  },
  run: { recipe: "default", concurrency: 3, maxFixRounds: 2, bestOf: 3 },
  plan: { detail: "auto" },
  git: { branchTemplate: "{slug}", finalize: "pr", draftPr: false },
};
