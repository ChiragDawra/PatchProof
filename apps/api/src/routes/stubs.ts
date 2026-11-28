import type { FastifyInstance } from "fastify";
import { accessGuard, type AccessLevel, type SessionStore } from "../auth";
import type { AppConfig } from "../config";
import { sendError } from "../http-errors";

interface StubRoute {
  method: "GET" | "POST";
  url: string;
  access: AccessLevel;
  owner: string;
}

/**
 * Every route in docs/API_CONTRACTS.md section 9 that the scaffold does not implement.
 * Access control is already enforced; the handler answers 501 NOT_IMPLEMENTED.
 * Replace entries with real handlers as work packages land.
 */
export const STUB_ROUTES: readonly StubRoute[] = [
  { method: "POST", url: "/api/v1/webhooks/github", access: "public", owner: "S2 + C6" },
  { method: "POST", url: "/api/v1/sandbox/runs", access: "operator", owner: "C6" },
  { method: "GET", url: "/api/v1/runs", access: "read", owner: "C6" },
  { method: "GET", url: "/api/v1/runs/:id", access: "read", owner: "C6" },
  { method: "GET", url: "/api/v1/runs/:id/events", access: "read", owner: "C6" },
  { method: "GET", url: "/api/v1/runs/:id/evidence", access: "read", owner: "C6" },
  { method: "GET", url: "/api/v1/runs/:id/trace", access: "read", owner: "C6" },
  { method: "POST", url: "/api/v1/runs/:id/cancel", access: "operator", owner: "C7" },
  { method: "POST", url: "/api/v1/runs/:id/retry", access: "operator", owner: "C6" },
  { method: "GET", url: "/api/v1/system/status", access: "read", owner: "C7" },
  { method: "POST", url: "/api/v1/system/stop", access: "operator", owner: "C7" },
  { method: "POST", url: "/api/v1/system/resume", access: "operator", owner: "C7" },
  { method: "GET", url: "/api/v1/metrics", access: "read", owner: "C6" },
  { method: "GET", url: "/api/v1/trap/results", access: "read", owner: "C8" },
];

export function registerStubRoutes(
  app: FastifyInstance,
  deps: { config: AppConfig; sessions: SessionStore },
): void {
  for (const route of STUB_ROUTES) {
    app.route({
      method: route.method,
      url: route.url,
      preHandler: accessGuard(route.access, deps.config, deps.sessions),
      handler: async (request, reply) =>
        sendError(
          request,
          reply,
          "NOT_IMPLEMENTED",
          `${route.method} ${route.url} is not implemented yet (work package ${route.owner})`,
        ),
    });
  }
}
