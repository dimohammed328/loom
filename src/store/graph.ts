/** A path from `from` to `to` following dependency edges, or undefined. */
export function findPath(
  from: string,
  to: string,
  dependsOn: (id: string) => readonly string[],
): string[] | undefined {
  const seen = new Set<string>();
  const walk = (id: string): string[] | undefined => {
    if (id === to) return [id];
    if (seen.has(id)) return undefined;
    seen.add(id);
    for (const next of dependsOn(id)) {
      const rest = walk(next);
      if (rest) return [id, ...rest];
    }
    return undefined;
  };
  return walk(from);
}
