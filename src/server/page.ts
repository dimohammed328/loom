/** The bundled frontend. Built once per process, on the first request. */
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { LoomError } from "../core/types.ts";

const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

type Files = Map<string, Blob>;
let files: Promise<Files> | undefined;

/**
 * Built explicitly rather than with an HTML import: outside development, Bun
 * names an HTML import's assets relative to the working directory, and
 * `loom serve` runs from anywhere.
 */
async function build(): Promise<Files> {
  const result = await Bun.build({
    entrypoints: [`${WEB_DIR}index.html`],
    root: WEB_DIR,
    publicPath: "/",
    naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]", asset: "[name]-[hash].[ext]" },
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    throw: false,
  });
  if (!result.success) throw new LoomError("invalid", `building the page failed: ${result.logs.join("\n")}`);
  return new Map(result.outputs.map((output) => [`/${basename(output.path)}`, output]));
}

export async function pageFile(path: string): Promise<Response | undefined> {
  files ??= build().catch((error) => {
    files = undefined;
    throw error;
  });
  const file = (await files).get(path === "/" ? "/index.html" : path);
  if (!file) return undefined;
  // Everything but the page itself has a content hash in its name.
  const cache = file.type.startsWith("text/html") ? "no-cache" : "public, max-age=31536000, immutable";
  return new Response(file, {
    headers: { "content-type": file.type, "cache-control": cache, "content-security-policy": "frame-ancestors 'none'" },
  });
}
