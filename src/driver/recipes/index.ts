import { bestOfN } from "./best-of-n.ts";
import { workRounds } from "./rounds.ts";
import type { Recipe } from "./types.ts";

export type { Recipe, RecipeContext, RecipeResult } from "./types.ts";

export const recipes: Record<string, Recipe> = {
  /** Worker, checks, validator, and fix rounds until it passes. */
  default: (ctx) => workRounds(ctx, { validator: true }),
  /** No validator: judged criteria stay open. */
  quick: (ctx) => workRounds(ctx, { validator: false }),
  "best-of-n": bestOfN,
};
