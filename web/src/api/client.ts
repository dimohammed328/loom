/** The REST API, one function per endpoint. */
import type { Check, Config, DeepPartial, Item, ItemPatch, Plan, RunFilter, RunRecord } from "../../../src/core/types.ts";
import type {
  ApiErrorBody,
  ApplyResponse,
  AuditFile,
  ConfigView,
  DoctorCheck,
  GroomSnapshot,
  GroomSummary,
  Inbox,
  ItemDetail,
  Job,
  ProjectDetail,
  ProjectSummary,
  ProjectTree,
  RunDetail,
} from "../../../src/server/protocol.ts";

export type Overrides = DeepPartial<Config>;
type EditableFields = Partial<Pick<ItemPatch, "title" | "body" | "tasks" | "dependsOn" | "overrides">> & {
  /** A criterion without an id is new. */
  criteria?: { id?: string; text: string; kind: string; command?: string }[];
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Build a URL path; values in the template are escaped and undefined query values are left out. */
export function url(path: string[], query: Record<string, string | number | undefined> = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const suffix = search.size ? `?${search}` : "";
  return `/api/${path.map(encodeURIComponent).join("/")}${suffix}`;
}

export async function readError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => undefined)) as Partial<ApiErrorBody> | undefined;
  const message = body?.error?.message ?? `the server answered ${response.status}`;
  return new ApiError(response.status, body?.error?.code ?? "internal", message);
}

async function request(method: string, target: string, body?: unknown): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(target, {
      method,
      ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
  } catch {
    throw new ApiError(0, "offline", "cannot reach the loom server");
  }
  if (!response.ok) throw await readError(response);
  return response;
}

const get = async <T>(...args: Parameters<typeof url>): Promise<T> => (await request("GET", url(...args))).json();
const send = async <T>(method: string, path: string[], body: unknown = {}): Promise<T> =>
  (await request(method, url(path), body)).json();

export const api = {
  projects: () => get<ProjectSummary[]>(["projects"]),
  project: (name: string) => get<ProjectDetail>(["projects", name]),
  updateProject: (name: string, patch: { checks?: Check[]; overrides?: Overrides }) =>
    send<ProjectDetail>("PATCH", ["projects", name], patch),
  writeContext: (name: string, text: string) => send<{ text: string }>("PUT", ["projects", name, "context"], { text }),
  tree: (name: string) => get<ProjectTree>(["projects", name, "tree"]),
  inbox: () => get<Inbox>(["inbox"]),

  item: (id: string) => get<ItemDetail>(["items", id]),
  patchItem: (id: string, patch: EditableFields) => send<Item>("PATCH", ["items", id], patch),
  approve: (id: string, children = false) => send<Item>("POST", ["items", id, "approve"], { children }),
  drop: (id: string, children = false) => send<Item>("POST", ["items", id, "drop"], { children }),
  retry: (id: string, note?: string) => send<Item>("POST", ["items", id, "retry"], { note }),
  markMerged: (id: string) => send<Item>("POST", ["items", id, "merged"]),
  addNote: (id: string, text: string) => send<Item>("POST", ["items", id, "notes"], { text }),
  runItem: (id: string, overrides?: Overrides) => send<Job>("POST", ["items", id, "run"], { overrides }),
  drain: (project?: string) => send<Job>("POST", ["drain"], { project }),

  runs: (filter: RunFilter = {}) => get<RunRecord[]>(["runs"], { ...filter }),
  run: (id: string) => get<RunDetail>(["runs", id]),
  transcript: async (id: string, invocation: string) =>
    (await request("GET", url(["runs", id, "transcripts", invocation]))).text(),
  abortRun: (id: string) => send<unknown>("POST", ["runs", id, "abort"]),
  evalRun: (id: string, overrides: Overrides) => send<Job>("POST", ["runs", id, "eval"], { overrides }),
  query: async (sql: string) =>
    (await send<{ rows: Record<string, unknown>[] }>("POST", ["runs", "query"], { sql })).rows,

  jobs: () => get<Job[]>(["jobs"]),
  abortJob: (id: string) => send<Job>("POST", ["jobs", id, "abort"]),
  refreshOutcomes: (project?: string) => send<Job>("POST", ["outcomes"], { project }),
  startAudit: (project: string, focus?: string) => send<Job>("POST", ["projects", project, "audits"], { focus }),
  audits: (project: string) => get<AuditFile[]>(["projects", project, "audits"]),
  audit: (project: string, file: string) =>
    get<{ name: string; text: string }>(["projects", project, "audits", file]),

  config: (scope: { project?: string; item?: string } = {}) => get<ConfigView>(["config"], scope),
  doctor: () => get<DoctorCheck[]>(["doctor"]),

  sessions: () => get<GroomSummary[]>(["groom"]),
  createSession: (project: string, message?: string) => send<GroomSnapshot>("POST", ["groom"], { project, message }),
  session: (id: string) => get<GroomSnapshot>(["groom", id]),
  validatePlan: (id: string, plan: Plan) => send<ApplyResponse>("POST", ["groom", id, "validate"], { plan }),
  approvePlan: (id: string, plan: Plan, ready: boolean) =>
    send<ApplyResponse>("POST", ["groom", id, "approve"], { plan, ready }),
  closeSession: (id: string) => send<null>("POST", ["groom", id, "close"]),
};
