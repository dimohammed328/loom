import type { Backend, BackendName } from "../core/types.ts";
import { ClaudeBackend } from "./claude.ts";
import { FakeBackend } from "./fake.ts";

export { FakeBackend, type FakeScript } from "./fake.ts";

export function createBackends(): Record<BackendName, Backend> {
  return { claude: new ClaudeBackend(), fake: new FakeBackend({}) };
}
