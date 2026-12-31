/** Agent-facing functions the server calls, replaceable in tests. */
import type { collectOutcomes, doctor, runAudit, runEval } from "../audit/index.ts";
import type { invokeRole, markMerged } from "../driver/index.ts";

export interface ServerDeps {
  invokeRole: typeof invokeRole;
  collectOutcomes: typeof collectOutcomes;
  runAudit: typeof runAudit;
  runEval: typeof runEval;
  doctor: typeof doctor;
  /** The item's work is in the default branch: mark it done. */
  markMerged: typeof markMerged;
}

/** Loaded on first use, so importing the server does not pull in the agent SDKs. */
export const defaultDeps: ServerDeps = {
  invokeRole: async (...args) => (await import("../driver/index.ts")).invokeRole(...args),
  collectOutcomes: async (...args) => (await import("../audit/index.ts")).collectOutcomes(...args),
  runAudit: async (...args) => (await import("../audit/index.ts")).runAudit(...args),
  runEval: async (...args) => (await import("../audit/index.ts")).runEval(...args),
  markMerged: async (...args) => (await import("../driver/index.ts")).markMerged(...args),
  doctor: async (...args) => (await import("../audit/index.ts")).doctor(...args),
};
