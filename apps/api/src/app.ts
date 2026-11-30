import { randomUUID } from "node:crypto";
import { isPatchProofError } from "@patchproof/contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuth, SessionStore } from "./auth";
import type { AppConfig } from "./config";
import { createControlPlane, type ControlPlane } from "./core/control-plane";
import type { Db } from "./db/connection";
import { httpStatusFor, sendError } from "./http-errors";
import { registerHealthRoutes } from "./routes/health";
import { registerRunRoutes } from "./routes/runs";
import { registerSystemRoutes } from "./routes/system";
import { registerWebhookRoutes } from "./routes/webhooks";

export interface BuildAppOptions {
  config: AppConfig;
  db: Db;
  logger?: boolean;
  /** Defaults to a control plane built from config (tests inject their own). */
  plane?: ControlPlane;
}

const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-hub-signature-256"]',
  'res.headers["set-cookie"]',
];

export async function buildApp({ config, db, logger = true, plane }: BuildAppOptions): Promise<FastifyInstance> {
  const controlPlane = plane ?? createControlPlane({ config, db });
  const app = Fastify({
    logger: logger
      ? { level: config.logLevel, redact: { paths: REDACT_PATHS, censor: "[REDACTED]" } }
      : false,
    genReqId: () => randomUUID(),
    bodyLimit: 1024 * 1024,
  });

  app.addHook("onSend", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  app.setErrorHandler((error, request, reply) => {
    if (isPatchProofError(error)) {
      return sendError(request, reply, error.code, error.message, httpStatusFor(error.code));
    }
    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error ? error.statusCode : undefined;
    const status = typeof statusCode === "number" ? statusCode : 500;
    if (status >= 400 && status < 500) {
      return sendError(request, reply, "INVALID_INPUT", "invalid request", status);
    }
    request.log.error({ err: error }, "unhandled error");
    return sendError(request, reply, "INTERNAL_ERROR", "internal error", 500);
  });

  app.setNotFoundHandler((request, reply) =>
    sendError(request, reply, "NOT_FOUND", "route not found"),
  );

  const sessions = new SessionStore();
  await registerAuth(app, config, sessions);
  registerHealthRoutes(app, { config, db, plane: controlPlane });
  registerRunRoutes(app, { config, db, plane: controlPlane, sessions });
  registerSystemRoutes(app, { config, db, plane: controlPlane, sessions });
  await registerWebhookRoutes(app, { config, plane: controlPlane });

  return app;
}
