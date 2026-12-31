#!/usr/bin/env bun
import { Command, CommanderError } from "commander";
import { EXIT_CODES, LoomError } from "../core/types.ts";
import { Context, type CliIo } from "./context.ts";
import { registerItemCommands } from "./items.ts";
import { registerOpsCommands } from "./ops.ts";
import { registerProjectCommands } from "./project.ts";
import { registerRunCommands } from "./run.ts";
import { registerRunLogCommands } from "./runs.ts";

export type { CliIo } from "./context.ts";

export function buildProgram(ctx: Context): Command {
  const program = new Command("loom")
    .description("plan software work and drive coding agents through it")
    .option("--root <dir>", "loom store (default: $LOOM_DIR)")
    // Both are inherited by the subcommands registered below.
    .exitOverride()
    .configureOutput({ writeOut: (s) => ctx.io.stdout(s), writeErr: (s) => ctx.io.stderr(s) });
  registerProjectCommands(program, ctx);
  registerItemCommands(program, ctx);
  registerRunCommands(program, ctx);
  registerRunLogCommands(program, ctx);
  registerOpsCommands(program, ctx);
  return program;
}

/** Run one command line (without the program name) and return its exit code. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const ctx = new Context(io);
  try {
    await buildProgram(ctx).parseAsync(argv, { from: "user" });
    return ctx.exitCode;
  } catch (error) {
    // Commander has already printed its own message.
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof LoomError) {
      ctx.warn(`error: ${error.message}`);
      return EXIT_CODES[error.code];
    }
    ctx.warn(error instanceof Error ? (error.stack ?? error.message) : String(error));
    return 1;
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
  // Exit once stdout has drained, without waiting on handles an agent SDK may leave open.
  process.stdout.write("", () => process.exit(code));
}
