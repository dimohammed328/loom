import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** $LOOM_DIR → $XDG_DATA_HOME/loom → ~/.local/share/loom */
export function resolveLoomDir(): string {
  const { LOOM_DIR, XDG_DATA_HOME } = process.env;
  if (LOOM_DIR) return resolve(LOOM_DIR);
  if (XDG_DATA_HOME) return resolve(XDG_DATA_HOME, "loom");
  return join(homedir(), ".local", "share", "loom");
}
