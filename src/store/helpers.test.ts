import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ID_ALPHABET, ID_LENGTH } from "../core/types.ts";
import { initStore, newId, normalizeRemote, resolveLoomDir, slugify } from "./index.ts";
import { useTempDir } from "./testing.ts";
import { stringifyToml } from "./toml.ts";

const dir = useTempDir();

describe("normalizeRemote", () => {
  test.each([
    "git@github.com:a/b.git",
    "https://github.com/a/b",
    "https://github.com/a/b.git",
    "https://github.com/a/b/",
    "https://user:token@github.com/a/b.git",
    "ssh://git@github.com/a/b.git",
    "ssh://git@github.com:22/a/b.git",
    "git://GitHub.com/a/b.git",
    "github.com:a/b",
    "github.com/a/b",
    "  git@github.com:a/b.git\n",
  ])("%s", (url) => {
    expect(normalizeRemote(url)).toBe("github.com/a/b");
  });

  test("keeps local paths", () => {
    expect(normalizeRemote("/srv/git/b.git")).toBe("/srv/git/b");
    expect(normalizeRemote("file:///srv/git/b.git")).toBe("/srv/git/b");
    expect(normalizeRemote("../b")).toBe("../b");
  });

  test("keeps path case and nested groups", () => {
    expect(normalizeRemote("git@gitlab.com:Group/Sub/Repo.git")).toBe("gitlab.com/Group/Sub/Repo");
  });
});

test("newId uses the alphabet and length", () => {
  const ids = Array.from({ length: 500 }, newId);
  for (const id of ids) {
    expect(id).toHaveLength(ID_LENGTH);
    expect([...id].every((c) => ID_ALPHABET.includes(c))).toBe(true);
  }
  expect(new Set(ids).size).toBeGreaterThan(495);
});

describe("slugify", () => {
  test.each([
    ["Add OAuth2 login!", "add-oauth2-login"],
    ["  Café — déjà vu  ", "cafe-deja-vu"],
    ["日本語", "change"],
    ["", "change"],
    ["---", "change"],
    ["a".repeat(39) + " tail", "a".repeat(39)],
    ["x".repeat(60), "x".repeat(40)],
  ])("%j", (title, slug) => {
    expect(slugify(title)).toBe(slug);
  });
});

test("resolveLoomDir precedence", () => {
  const { LOOM_DIR, XDG_DATA_HOME } = process.env;
  try {
    process.env.LOOM_DIR = "/x/store";
    process.env.XDG_DATA_HOME = "/x/data";
    expect(resolveLoomDir()).toBe("/x/store");
    delete process.env.LOOM_DIR;
    expect(resolveLoomDir()).toBe("/x/data/loom");
    delete process.env.XDG_DATA_HOME;
    expect(resolveLoomDir()).toBe(join(homedir(), ".local/share/loom"));
  } finally {
    if (LOOM_DIR === undefined) delete process.env.LOOM_DIR;
    else process.env.LOOM_DIR = LOOM_DIR;
    if (XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = XDG_DATA_HOME;
  }
});

describe("initStore", () => {
  test("creates a git repo with a gitignore, idempotently", async () => {
    const root = join(dir(), "deep", "store");
    await initStore(root);
    await initStore(root);
    expect(existsSync(join(root, ".git"))).toBe(true);
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("worktrees/\nlocal.toml\n");
  });

  test("keeps existing ignore entries", async () => {
    await mkdir(join(dir(), ".git"));
    await writeFile(join(dir(), ".gitignore"), "secret\nlocal.toml");
    await initStore(dir());
    expect(await readFile(join(dir(), ".gitignore"), "utf8")).toBe("secret\nlocal.toml\nworktrees/\n");
  });
});

describe("stringifyToml", () => {
  test("round-trips through Bun.TOML.parse", () => {
    const value = {
      text: 'tab\there "quoted" back\\slash\\t\nnew line é 😀 # not a comment',
      num: -3,
      float: 1.5,
      yes: true,
      list: ["a", 1],
      checks: [{ name: "a", command: "x" }, { name: "b" }],
      overrides: { roles: { worker: { model: "m" } }, "odd key.x": { a: 1 } },
    };
    expect(Bun.TOML.parse(stringifyToml(value)) as unknown).toEqual(value);
  });

  test("refuses values it cannot write faithfully", () => {
    expect(() => stringifyToml({ a: "\u0001" })).toThrow();
    expect(() => stringifyToml({ a: Number.NaN })).toThrow();
  });
});
