/** Running external programs, injectable so tests never touch the real `gh`. */

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** `command` is the program followed by its arguments. A missing program gives code 127. */
export type ExecRunner = (command: string[], options?: { cwd?: string }) => Promise<ExecResult>;

export const exec: ExecRunner = async (command, options = {}) => {
  try {
    const child = Bun.spawn(command, {
      cwd: options.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Never sit waiting for a password or a confirmation.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      timeout: 60_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    return { code: 127, stdout: "", stderr: (error as Error).message };
  }
};
