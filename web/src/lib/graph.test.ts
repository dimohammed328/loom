import { expect, test } from "bun:test";
import { layoutGraph } from "./graph.ts";

test("dependencies are placed to the left, unknown ones are ignored", () => {
  const { positions, edges } = layoutGraph([
    { id: "b", dependsOn: ["a", "elsewhere", "a"] },
    { id: "a", dependsOn: [] },
    { id: "c", dependsOn: ["b"] },
  ]);
  expect(edges).toEqual([
    { id: "a>b", source: "a", target: "b" },
    { id: "b>c", source: "b", target: "c" },
  ]);
  const x = (id: string) => positions.get(id)!.x;
  expect(x("a")).toBeLessThan(x("b"));
  expect(x("b")).toBeLessThan(x("c"));
  expect(layoutGraph([]).edges).toEqual([]);
});
