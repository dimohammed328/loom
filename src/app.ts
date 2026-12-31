/** Wires store, config, prompts, backends, run log and driver into an `App`. */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CONFIG, loadUserConfig, mergeConfig, openPrompts } from "./config/index.ts";
import {
  LoomError,
  type App,
  type Backend,
  type BackendName,
  type Config,
  type ConfigLayer,
  type DeepPartial,
  type Driver,
} from "./core/types.ts";
import { openRunLog } from "./runlog/index.ts";
import { openStore, resolveLoomDir } from "./store/index.ts";

export interface CreateAppOptions {
  root?: string;
  /** Replace individual backends (tests). */
  backends?: Partial<Record<BackendName, Backend>>;
  /** Replace the driver (tests). */
  createDriver?: (deps: Omit<App, "driver">) => Driver;
}

const BACKEND_NAMES: readonly BackendName[] = ["claude", "fake"];

export async function createApp(opts: CreateAppOptions = {}): Promise<App> {
  const root = resolve(opts.root ?? resolveLoomDir());
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new LoomError("config", `no loom store at ${root}; run \`loom init\` first`);
  }

  const store = openStore(root);
  const prompts = openPrompts(store.root);
  const runlog = openRunLog(store);

  // Loaded on demand: the backends pull in the vendor SDKs.
  const overrides = opts.backends ?? {};
  const backends = (
    BACKEND_NAMES.every((name) => overrides[name])
      ? { ...overrides }
      : { ...(await import("./agents/index.ts")).createBackends(), ...overrides }
  ) as Record<BackendName, Backend>;

  async function resolveConfig(
    itemId: string | undefined,
    projectName: string,
    extra?: DeepPartial<Config>,
  ): Promise<Config> {
    const project = await store.getProject(projectName);
    if (!project) throw new LoomError("not-found", `no project named "${projectName}"`);
    const item = itemId === undefined ? undefined : await store.requireItem(itemId);
    const epic = item?.type === "story" && item.parent ? await store.requireItem(item.parent) : undefined;

    const layers: ConfigLayer[] = [
      { source: "defaults", values: DEFAULT_CONFIG },
      { source: "user", values: await loadUserConfig(store.root) },
      { source: "project", values: project.overrides ?? {} },
      { source: "epic", values: epic?.overrides ?? {} },
      { source: "item", values: item?.overrides ?? {} },
      { source: "cli", values: extra ?? {} },
    ];
    return mergeConfig(layers);
  }

  const deps = { store, runlog, prompts, backends, resolveConfig };
  const createDriver = opts.createDriver ?? (await import("./driver/index.ts")).createDriver;
  return { ...deps, driver: createDriver(deps) };
}
