/** Child process for the resume tests: runs an item and dies, without any cleanup, during a chosen agent call. */
import { join } from "node:path";
import { FakeBackend } from "../agents/fake.ts";
import { createApp } from "../app.ts";
import type { AgentRequest, RoleName } from "../core/types.ts";
import { createDriver } from "./index.ts";
import { judge, writes } from "./testing-agents.ts";

const [root, itemId, dieIn, dieAt] = process.argv.slice(2) as [string, string, RoleName, string];

const orDie = (role: RoleName, act: (request: AgentRequest, call: number) => unknown) =>
  async (request: AgentRequest, call: number) => {
    if (role === dieIn && call === Number(dieAt)) {
      await Bun.write(join(request.cwd, "partial.txt"), "half");
      process.kill(process.pid, "SIGKILL");
      await Bun.sleep(10_000);
    }
    return (await act(request, call)) as object;
  };

const fake = new FakeBackend({
  worker: orDie("worker", (request, call) => writes({ [`w${call}.txt`]: "x" })(request)),
  validator: orDie("validator", (request) => judge("unmet", "needs w-fixed")(request)),
});
const app = await createApp({ root, backends: { claude: fake, fake }, createDriver });
await app.driver.run(itemId);
