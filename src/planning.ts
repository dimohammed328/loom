import { PLAN_SCHEMA } from "./core/schemas.ts";
import type { App, Config } from "./core/types.ts";

/** How the planner hands its plan over: a host tool (web chat) or the CLI (terminal session). */
export type PlanDelivery = "tool" | "cli";

const DELIVERY: Record<PlanDelivery, string> = {
  tool:
    "As soon as you have a first complete version of the plan, call the `propose_plan` tool with it. " +
    "The owner sees the plan in a panel beside this conversation, where they can read it, edit it directly, and approve it, " +
    "so do not also write the whole plan out in the chat: say briefly what you proposed and what you are unsure about. " +
    "When the owner asks for changes, or sends back an edited plan, call `propose_plan` again with the full revised plan. " +
    "If the tool returns validation errors, fix them and call it again. Approval happens in the panel; nothing is created from your proposal alone.",
  cli:
    "Present the plan to the owner in readable form and revise it until they approve. " +
    "When they have approved it, submit it yourself by running `loom apply -` with the plan JSON on standard input, then report the ids it prints. " +
    "Submitted items are created as drafts for the owner to approve; nothing starts running from your submission alone.",
};

/** Variables for the `planner` prompt template. */
export async function plannerVars(
  app: Pick<App, "store">,
  project: string,
  config: Config,
  delivery: PlanDelivery,
): Promise<Record<string, string>> {
  const found = await app.store.getProject(project);
  const checks = (found?.checks ?? []).map((check) => `- ${check.name}: \`${check.command}\``).join("\n");
  const open = (await app.store.listItems({ project })).filter(
    (item) => item.status !== "done" && item.status !== "dropped",
  );
  const existing = open
    .map((item) => {
      const parent = item.parent ? `, in epic ${item.parent}` : "";
      return `- \`${item.id}\` ${item.type} (${item.status}${parent}): ${item.title}`;
    })
    .join("\n");
  return {
    project,
    context: (await app.store.readContext(project)).trim() || "(none)",
    checks: checks || "(none)",
    plan_detail: config.plan.detail,
    plan_schema: JSON.stringify(PLAN_SCHEMA, null, 2),
    existing_items: existing || "(none)",
    delivery: DELIVERY[delivery],
  };
}
