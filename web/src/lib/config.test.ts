import { expect, test } from "bun:test";
import { getPath, inherited, setPath, sourceOf } from "./config.ts";

test("setPath sets, replaces and removes without touching its input", () => {
  const start = { roles: { worker: { model: "a" } } };
  const set = setPath(start, "roles.worker.effort", "high");
  expect(set).toEqual({ roles: { worker: { model: "a", effort: "high" } } });
  expect(setPath(set, "run.bestOf", 2)).toEqual({ ...set, run: { bestOf: 2 } });
  expect(setPath(start, "roles.worker.model", undefined)).toEqual({});
  expect(start).toEqual({ roles: { worker: { model: "a" } } });
});

test("the last layer with a value is its source", () => {
  const layers = [
    { source: "defaults", values: { run: { bestOf: 3, recipe: "default" } } },
    { source: "project", values: { run: { bestOf: 4 } } },
    { source: "item", values: { run: { bestOf: 5 } } },
  ];
  expect(sourceOf(layers, "run.bestOf")?.source).toBe("item");
  expect(sourceOf(layers, "run.recipe")?.source).toBe("defaults");
  expect(sourceOf(layers, "run.nope")).toBeUndefined();
  expect(inherited(layers, "item", "run.bestOf")).toEqual({ value: 4, source: "project" });
  expect(getPath({ git: { draftPr: false } }, "git.draftPr")).toBe(false);
});
