import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LoomError, type Prompts } from "../core/types.ts";

const PACKAGED_DIR = fileURLToPath(new URL("../../prompts/", import.meta.url));

/** A template name is a file stem, never a path. */
const TEMPLATE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;

/** Substitute `{{name}}` in a single pass; substituted values are never re-expanded. */
export function renderTemplate(source: string, vars: Record<string, string>): string {
  return source.replace(PLACEHOLDER, (_match, name: string) => {
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    if (value === undefined) {
      throw new LoomError("config", `template variable "${name}" was not supplied`);
    }
    return value;
  });
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw new LoomError("config", `${path}: cannot read: ${(err as Error).message}`);
  }
}

async function templateNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !e.isDirectory() && e.name.endsWith(".md"))
      .map((e) => e.name.slice(0, -".md".length))
      .filter((name) => TEMPLATE_NAME.test(name));
  } catch (err) {
    if (isMissing(err)) return [];
    throw new LoomError("config", `${dir}: cannot list: ${(err as Error).message}`);
  }
}

/** Templates from `<root>/prompts/` override the packaged ones. Read from disk on every call. */
export function openPrompts(root: string, packagedDir: string = PACKAGED_DIR): Prompts {
  const dirs = [join(root, "prompts"), packagedDir];

  async function load(name: string): Promise<string> {
    if (TEMPLATE_NAME.test(name)) {
      for (const dir of dirs) {
        const source = await readIfPresent(join(dir, `${name}.md`));
        if (source !== undefined) return source;
      }
    }
    throw new LoomError("not-found", `unknown prompt template "${name}"`);
  }

  return {
    async render(name, vars) {
      const source = await load(name);
      const hash = new Bun.CryptoHasher("sha256").update(source).digest("hex").slice(0, 12);
      try {
        return { template: name, hash, text: renderTemplate(source, vars) };
      } catch (err) {
        if (err instanceof LoomError) {
          throw new LoomError(err.code, `prompt "${name}": ${err.message}`);
        }
        throw err;
      }
    },
    async list() {
      const names = await Promise.all(dirs.map(templateNames));
      return [...new Set(names.flat())].sort();
    },
  };
}
