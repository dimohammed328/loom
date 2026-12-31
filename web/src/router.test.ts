import { expect, test } from "bun:test";
import { href, parseRoute } from "./router.ts";

test("every link parses back to its route", () => {
  expect(parseRoute(href.inbox())).toEqual({ view: "inbox" });
  expect(parseRoute("")).toEqual({ view: "inbox" });
  expect(parseRoute(href.project("my.app"))).toEqual({ view: "project", project: "my.app", tab: "work" });
  expect(parseRoute(href.project("app", "graph"))).toEqual({ view: "project", project: "app", tab: "graph" });
  expect(parseRoute(href.item("abc"))).toEqual({ view: "item", id: "abc" });
  expect(parseRoute(href.run("2026-a"))).toEqual({ view: "run", id: "2026-a" });
  expect(parseRoute(href.session("s"))).toEqual({ view: "session", id: "s" });
  expect(parseRoute(href.runs({ project: "a b", kind: undefined }))).toEqual({ view: "runs", query: { project: "a b" } });
  expect(parseRoute(href.settings())).toEqual({ view: "settings" });
});

test("unknown paths", () => {
  for (const hash of ["#/nope", "#/p/app/nope", "#/item", "#/item/a/b", "#/p/app/work/x"]) {
    expect(parseRoute(hash)).toEqual({ view: "not-found" });
  }
});
