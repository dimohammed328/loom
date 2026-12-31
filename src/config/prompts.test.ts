import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openPrompts, renderTemplate } from "./index.ts";
import { loomError, tempDirs } from "./testing.ts";

const tempDir = tempDirs();
const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 12);

describe("renderTemplate", () => {
  test("substitutes repeated and spaced placeholders, ignoring extra vars", () => {
    expect(renderTemplate("{{a}} {{ a }} {{\ta\n}} {{b_2}}", { a: "x", b_2: "y", unused: "z" })).toBe("x x x y");
  });

  test("inserts values literally, without re-expansion", () => {
    expect(renderTemplate("{{a}}|{{b}}", { a: "{{b}} $& $1", b: "" })).toBe("{{b}} $& $1|");
  });

  test("leaves non-placeholders alone", () => {
    const source = '{slug} {{}} {{ two words }} {{"json": 1}} }} {{';
    expect(renderTemplate(source, {})).toBe(source);
  });

  test.each(["missing", "constructor", "toString"])("an unsupplied %s is an error naming it", async (name) => {
    expect(await loomError(() => renderTemplate(`hi {{ ${name} }}`, {}))).toContain(`"${name}"`);
  });
});

describe("openPrompts", () => {
  test("renders the packaged template with a hash of its source", async () => {
    const packaged = await tempDir({ "worker.md": "Do {{title}}" });
    const prompts = openPrompts(await tempDir(), packaged);
    expect(await prompts.render("worker", { title: "it" })).toEqual({
      template: "worker",
      hash: sha("Do {{title}}"),
      text: "Do it",
    });
    const other = await prompts.render("worker", { title: "else" });
    expect(other.hash).toBe(sha("Do {{title}}"));
    expect(other.hash).toMatch(/^[0-9a-f]{12}$/);
  });

  test("user override wins and is read on every call", async () => {
    const packaged = await tempDir({ "worker.md": "packaged", "validator.md": "v" });
    const root = await tempDir({ "prompts/worker.md": "mine" });
    const prompts = openPrompts(root, packaged);
    expect(await prompts.render("worker", {})).toEqual({ template: "worker", hash: sha("mine"), text: "mine" });
    expect((await prompts.render("validator", {})).text).toBe("v");
    await writeFile(join(root, "prompts/worker.md"), "edited");
    expect((await prompts.render("worker", {})).text).toBe("edited");
  });

  test.each(["nope", "../secret", "a/b", "", ".hidden"])("unknown template %j is not-found", async (name) => {
    const root = await tempDir({ "secret.md": "no", "prompts/.hidden.md": "no", "prompts/a/b.md": "no" });
    const prompts = openPrompts(root, await tempDir());
    await loomError(() => prompts.render(name, {}), "not-found");
  });

  test("a missing variable names the template and variable", async () => {
    const prompts = openPrompts(await tempDir(), await tempDir({ "worker.md": "{{body}}" }));
    expect(await loomError(() => prompts.render("worker", {}))).toBe(
      'prompt "worker": template variable "body" was not supplied',
    );
  });

  test("lists the sorted union of markdown templates", async () => {
    const packaged = await tempDir({ "worker.md": "", "auditor.md": "", "notes.txt": "" });
    const root = await tempDir({ "prompts/worker.md": "", "prompts/custom.md": "", "prompts/sub/x.md": "" });
    expect(await openPrompts(root, packaged).list()).toEqual(["auditor", "custom", "worker"]);
  });

  test("missing directories are fine", async () => {
    const dir = await tempDir();
    expect(await openPrompts(dir, join(dir, "none")).list()).toEqual([]);
  });

  test("the default packaged directory is the repository's prompts/", async () => {
    const dir = new URL("../../prompts/", import.meta.url).pathname;
    const expected = [...new Bun.Glob("*.md").scanSync(dir)].map((f) => f.slice(0, -3)).sort();
    expect(await openPrompts(await tempDir()).list()).toEqual(expected);
  });
});

/** The "Prompt variables" table in docs/DESIGN.md. */
const PACKAGED_VARS: Record<string, string[]> = {
  worker: ["title", "body", "criteria", "tasks", "context", "checks", "epic"],
  "worker-fix": ["fix_notes", "criteria"],
  validator: ["title", "body", "criteria", "diff_base", "context", "worker_summary"],
  resolver: ["title", "body", "integration_branch", "conflicts", "context"],
  planner: ["project", "context", "checks", "plan_detail", "plan_schema", "existing_items", "delivery"],
  auditor: ["project", "schema", "focus"],
};

describe("packaged templates", () => {
  test("every template in prompts/ has documented variables, and none is absent", async () => {
    const names = await openPrompts(await tempDir()).list();
    expect(names).toEqual(Object.keys(PACKAGED_VARS).sort());
  });

  test.each(Object.entries(PACKAGED_VARS))("%s renders with its documented variables", async (name, vars) => {
    const values = Object.fromEntries(vars.map((v) => [v, `<${v}>`]));
    const rendered = await openPrompts(await tempDir()).render(name, values);
    expect(rendered.text.length).toBeGreaterThan(0);
  });
});
