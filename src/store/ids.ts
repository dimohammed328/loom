import { randomInt } from "node:crypto";
import { ID_ALPHABET, ID_LENGTH } from "../core/types.ts";

/** A random item id. Uniqueness against the store is the store's job. */
export function newId(): string {
  let id = "";
  for (let i = 0; i < ID_LENGTH; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return id;
}

const SLUG_MAX = 40;

/** Lowercase ASCII kebab-case, at most 40 chars, never empty. */
export function slugify(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
  return slug || "change";
}
