import { createWriteStream, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { constants, createGzip, gunzipSync } from "node:zlib";
import { LoomError } from "../core/types.ts";
import { isSafeId, TRANSCRIPTS_DIR, transcriptPath } from "./files.ts";

export function createTranscriptWriter(runDir: string, invocationId: string) {
  if (!isSafeId(invocationId)) {
    throw new LoomError("invalid", `invalid invocation id: ${JSON.stringify(invocationId)}`);
  }
  const path = transcriptPath(invocationId);
  mkdirSync(join(runDir, TRANSCRIPTS_DIR), { recursive: true });
  const gzip = createGzip();
  const done = pipeline(gzip, createWriteStream(join(runDir, path)));
  // A stream failure is reported by close(); don't let it surface as unhandled before then.
  done.catch(() => {});
  let closed = false;

  return {
    path,
    /** Messages arriving after close() (e.g. from an aborted backend) are dropped. */
    write(message: unknown): void {
      if (closed) return;
      gzip.write(`${JSON.stringify(message) ?? "null"}\n`);
    },
    close(): Promise<void> {
      if (!closed) {
        closed = true;
        gzip.end();
      }
      return done;
    },
  };
}

export async function readTranscriptFile(runDir: string, invocationId: string): Promise<string | undefined> {
  if (!isSafeId(invocationId)) return undefined;
  let compressed: Buffer;
  try {
    compressed = await readFile(join(runDir, transcriptPath(invocationId)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (compressed.length === 0) return "";
  // Z_SYNC_FLUSH returns what is recoverable from a transcript cut off by a crash.
  return gunzipSync(compressed, { finishFlush: constants.Z_SYNC_FLUSH }).toString("utf8");
}
