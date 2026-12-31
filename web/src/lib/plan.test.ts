import { expect, test } from "bun:test";
import type { Plan, PlanError, PlanItem } from "../../../src/core/types.ts";
import { addStory, allItems, dependencyChoices, errorPath, errorsAt, errorText, removeItem, updateItem } from "./plan.ts";

const story = (ref: string, dependsOn: string[] = []): PlanItem => ({
  ref, type: "story", title: ref, body: "", criteria: [], dependsOn,
});
const plan = (): Plan => ({
  project: "demo",
  items: [
    { ...story("e"), type: "epic", children: [story("a"), story("b", ["a"]), story("c", ["b"])] },
    story("solo", ["a"]),
  ],
});
const refs = (p: Plan) => allItems(p).map(({ item }) => item.ref);

test("updateItem changes one item and nothing else", () => {
  const before = plan();
  const after = updateItem(before, [0, 1], { title: "B!" });
  expect(after.items[0]!.children!.map((s) => s.title)).toEqual(["a", "B!", "c"]);
  expect(updateItem(before, [1], { title: "S!" }).items[1]!.title).toBe("S!");
  expect(before).toEqual(plan());
  expect(after.items[1]).toBe(before.items[1]!);
});

test("addStory picks an unused ref", () => {
  const once = addStory(plan(), 0);
  const twice = addStory(once);
  expect(refs(twice)).toEqual(["e", "a", "b", "c", "story-6", "solo", "story-7"]);
  const reused = addStory({ project: "demo", items: [story("story-2")] });
  expect(refs(reused)).toEqual(["story-2", "story-3"]);
});

test("removeItem also removes dependencies on it", () => {
  const without = removeItem(plan(), [0, 0]);
  expect(refs(without)).toEqual(["e", "b", "c", "solo"]);
  expect(allItems(without).map(({ item }) => item.dependsOn)).toEqual([[], [], ["b"], []]);
  const noEpic = removeItem(plan(), [0]);
  expect(noEpic.items).toEqual([story("solo")]);
  expect(removeItem(plan(), [9])).toEqual(plan());
});

test("dependencyChoices leaves out what would make a cycle", () => {
  const p = plan();
  const choices = (item: PlanItem) => dependencyChoices(p, item).map((c) => c.ref);
  expect(choices(p.items[0]!.children![0]!)).toEqual([]);
  expect(choices(p.items[0]!.children![2]!)).toEqual(["a", "b", "solo"]);
  expect(choices(p.items[0]!)).toEqual([]);
});

test("errors are found by item and field", () => {
  const error = (path: string) => ({ path, code: "missing-field" as const, message: "" });
  const errors = [error("items[0].title"), error("items[0].children[1].criteria[0].text"), error("items[01]")];
  expect(errorPath([0, 1])).toBe("items[0].children[1]");
  expect(errorsAt(errors, "items[0].title")).toHaveLength(1);
  expect(errorsAt(errors, `${errorPath([0, 1])}.criteria`)).toHaveLength(1);
  expect(errorsAt(errors, "items[0]")).toHaveLength(2);
});

test("errorText names the field, not its path", () => {
  const error = (path: string, message: string) => errorText({ path, message, code: "missing-field" } as PlanError);
  expect(error("items[0].title", "items[0].title is required")).toBe("Title is required");
  expect(error("items[0]", "items[0] is required")).toBe("This item is required");
  expect(error("items[0].dependsOn[0]", 'unknown item "x"')).toBe('Unknown item "x"');
});
