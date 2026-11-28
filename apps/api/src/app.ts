import { randomUUID } from "node:crypto";
import { isPatchProofError } from "@patchproof/contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuth, SessionStore } from "./auth";
import type { AppConfig } from "./config";
import type { Db } from "./db/connection";
import { sendError } from "./http-errors";
import { registerHealthRoutes } from "./routes/health";
import { registerStubRoutes } from "./routes/stubs";

export interface BuildAppOptions {
  config: AppConfig;
  db: Db;
  logger?: boolean;
}

const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-hub-signature-256"]',
  'res.headers["set-cookie"]',
];

export async function buildApp({ config, db, logger = true }: BuildAppOptions): Promise<FastifyInstance> {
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
      return sendError(request, reply, error.code, error.message);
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
  registerHealthRoutes(app, { config, db });
  registerStubRoutes(app, { config, sessions });

  return app;
}
