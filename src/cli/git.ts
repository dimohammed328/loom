/** Read-only questions about the repository the command was run in. */

/** Trimmed stdout of a git command, or undefined when it fails or prints nothing. */
export function gitOutput(args: string[], cwd: string, env: Record<string, string | undefined>): string | undefined {
  const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "ignore" });
  if (!result.success) return undefined;
  return result.stdout.toString().trim() || undefined;
}
