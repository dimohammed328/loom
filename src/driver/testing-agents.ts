/** Scripted agent behaviour for tests. */
import { join } from "node:path";
import type { AgentRequest, AgentResult, Criterion, ValidatorReport, WorkerReport } from "../core/types.ts";

export async function sh(cwd: string, command: string): Promise<string> {
  const child = Bun.spawn(["/bin/sh", "-c", command], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command}: ${err || out}`);
  return out.trim();
}

// ── scripted agents ──

export const report = (extra: Partial<WorkerReport> = {}): Partial<AgentResult> => ({
  output: { summary: "did it", tasks: [], concerns: [], complete: true, ...extra },
});

/** A worker that writes files and commits them. */
export const writes =
  (files: Record<string, string>, message = "Change files") =>
  async ({ cwd }: AgentRequest): Promise<Partial<AgentResult>> => {
    for (const [name, content] of Object.entries(files)) await Bun.write(join(cwd, name), content);
    await sh(cwd, `git add -A && git commit -qm '${message}'`);
    return report();
  };

/** The criterion ids listed in a validator prompt. */
const asked = (request: AgentRequest) => [...request.prompt.matchAll(/^- (c\d+): /gm)].map((match) => match[1]!);

export const judge =
  (status: "met" | "unmet" = "met", fixNotes = status === "met" ? "" : "make it right") =>
  (request: AgentRequest): Partial<AgentResult> => {
    const output: ValidatorReport = {
      verdicts: asked(request).map((id) => ({ id, status, evidence: `looked: ${status}` })),
      summary: status,
      fixNotes,
    };
    return { output };
  };

export const judged = (id: string, text = `behaviour ${id}`): Criterion => ({ id, text, kind: "judged", status: "open" });
export const command = (id: string, cmd: string): Criterion => ({
  id,
  text: `command ${id}`,
  kind: "command",
  command: cmd,
  status: "open",
});
