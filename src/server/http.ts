/** JSON helpers and a small path router for the REST API. */
import { LoomError, type LoomErrorCode } from "../core/types.ts";
import type { ApiErrorBody } from "./protocol.ts";

const HTTP_STATUS: Record<LoomErrorCode, number> = {
  "not-found": 404,
  duplicate: 409,
  cycle: 409,
  conflict: 409,
  invalid: 400,
  config: 400,
  git: 500,
  backend: 502,
};

export function errorResponse(status: number, code: string, message: string): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return Response.json(body, { status });
}

export function toErrorResponse(error: unknown): Response {
  if (error instanceof LoomError) return errorResponse(HTTP_STATUS[error.code], error.code, error.message);
  console.error("request failed:", error);
  return errorResponse(500, "internal", error instanceof Error ? error.message : String(error));
}

export type Body = Record<string, unknown>;

export interface RouteContext {
  params: Record<string, string>;
  query: URLSearchParams;
  /** The parsed JSON object; empty when the request has no body. */
  body: Body;
}

type Handler = (ctx: RouteContext) => unknown;

async function readBody(request: Request): Promise<Body> {
  const text = await request.text();
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new LoomError("invalid", "the request body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LoomError("invalid", "the request body must be a JSON object");
  }
  return value as Body;
}

export class Router {
  private readonly routes: { method: string; segments: string[]; handler: Handler }[] = [];

  /** `pattern` segments starting with ":" are parameters. A handler returns JSON or a Response. */
  on(method: string, pattern: string, handler: Handler): this {
    this.routes.push({ method, segments: pattern.split("/"), handler });
    return this;
  }

  async handle(request: Request, url: URL): Promise<Response> {
    try {
      let path: string[];
      try {
        path = url.pathname.split("/").map(decodeURIComponent);
      } catch {
        throw new LoomError("invalid", "malformed URL");
      }
      let pathExists = false;
      for (const route of this.routes) {
        const params = match(route.segments, path);
        if (!params) continue;
        pathExists = true;
        if (route.method !== request.method) continue;
        const body = request.method === "GET" ? {} : await readBody(request);
        const result = await route.handler({ params, query: url.searchParams, body });
        return result instanceof Response ? result : Response.json(result ?? null);
      }
      if (pathExists) return errorResponse(405, "invalid", `${request.method} is not supported here`);
      return errorResponse(404, "not-found", `no such endpoint: ${url.pathname}`);
    } catch (error) {
      return toErrorResponse(error);
    }
  }
}

function match(pattern: string[], path: string[]): Record<string, string> | undefined {
  if (pattern.length !== path.length) return undefined;
  const params: Record<string, string> = {};
  for (const [i, segment] of pattern.entries()) {
    const actual = path[i]!;
    if (segment.startsWith(":")) {
      if (!actual) return undefined;
      params[segment.slice(1)] = actual;
    } else if (segment !== actual) return undefined;
  }
  return params;
}

/**
 * The API runs commands on this machine, so requests that another website makes
 * the browser send are refused: the Host must be this machine (DNS rebinding)
 * and an Origin, when present, must be this server.
 */
export function isTrusted(request: Request, port: number): boolean {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const host = request.headers.get("host");
  if (!host || !hosts.includes(host)) return false;
  const origin = request.headers.get("origin");
  return origin === null || origin === `http://${host}`;
}
