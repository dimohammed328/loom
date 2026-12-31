/** Run a short-lived CLI command (git, gh) and capture its output. */

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Variables that would point git at some other repository when loom itself runs inside a git hook. */
const GIT_LOCATION_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY",
];

/** The current environment, without variables that redirect git. */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !GIT_LOCATION_VARS.includes(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

/** Never throws: a missing executable is reported as exit code 127. */
export async function exec(
  cmd: string[],
  opts: { cwd: string; env?: Record<string, string>; stdin?: string },
): Promise<ExecResult> {
  try {
    const child = Bun.spawn(cmd, {
      cwd: opts.cwd,
      // Nothing may wait for a person: no credential prompts, no editors.
      env: childEnv({ GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GH_PROMPT_DISABLED: "1", ...opts.env }),
      stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}
