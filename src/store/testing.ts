import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import type { PlanItem, Store } from "../core/types.ts";
import { openStore } from "./store.ts";

/** A fresh temp directory for each test. */
export function useTempDir(): () => string {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "store-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return () => dir;
}

export async function storeWithProject(dir: string, name = "demo"): Promise<Store> {
  const store = openStore(dir);
  await store.createProject({ name, repo: `git@github.com:acme/${name}.git`, defaultBranch: "main", checks: [] });
  return store;
}

export const story = (ref: string, extra: Partial<PlanItem> = {}): PlanItem => ({
  ref,
  type: "story",
  title: `Story ${ref}`,
  body: "",
  criteria: [],
  ...extra,
});

export const epic = (ref: string, extra: Partial<PlanItem> = {}): PlanItem =>
  story(ref, { type: "epic", title: `Epic ${ref}`, ...extra });
