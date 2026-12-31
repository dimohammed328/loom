import { expect, test } from "bun:test";
import { ago, cost, count, duration, plural, tokens } from "./format.ts";

test("ago", () => {
  const now = new Date("2026-06-10T12:00:00Z");
  const at = (iso: string) => ago(iso, now);
  expect(at("2026-06-10T11:59:30Z")).toBe("just now");
  expect(at("2026-06-10T11:15:00Z")).toBe("45m ago");
  expect(at("2026-06-10T02:00:00Z")).toBe("10h ago");
  expect(at("2026-06-07T12:00:00Z")).toBe("3d ago");
  expect(at("2026-05-01T12:00:00Z")).toBe("May 1");
  expect(at("2025-05-01T12:00:00Z")).toBe("May 1, 2025");
});

test("amounts", () => {
  expect([duration(20), duration(59_600), duration(125_000), duration(3_720_000)]).toEqual([
    "20ms", "1m 0s", "2m 5s", "1h 2m",
  ]);
  expect([count(999), count(1234), count(45_600), count(999_900)]).toEqual(["999", "1.2k", "46k", "1.0M"]);
  expect([cost(undefined), cost(0.001), cost(1.5)]).toEqual(["", "<$0.01", "~$1.50"]);
  expect(tokens({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 990 })).toBe("1.0k in, 5 out");
  expect([plural(1, "story", "stories"), plural(2, "story", "stories")]).toEqual(["1 story", "2 stories"]);
});
