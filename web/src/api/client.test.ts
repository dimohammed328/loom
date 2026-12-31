import { expect, test } from "bun:test";
import { readError, url } from "./client.ts";

test("url escapes path parts and skips empty query values", () => {
  expect(url(["projects", "a/b", "tree"])).toBe("/api/projects/a%2Fb/tree");
  expect(url(["runs"], { project: "my app", kind: undefined, itemId: "", limit: 5 })).toBe(
    "/api/runs?project=my+app&limit=5",
  );
});

test("readError uses the server's message and copes with other bodies", async () => {
  const body = { error: { code: "conflict", message: "busy" } };
  expect(await readError(Response.json(body, { status: 409 }))).toMatchObject({
    status: 409,
    code: "conflict",
    message: "busy",
  });
  expect(await readError(new Response("<html>", { status: 502 }))).toMatchObject({ code: "internal", status: 502 });
});
