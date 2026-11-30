import { RunStateSchema, SandboxRunRequestSchema, UuidSchema } from "@patchproof/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { accessGuard, type SessionStore } from "../auth";
import type { AppConfig } from "../config";
import type { ControlPlane } from "../core/control-plane";
import { buildEvidence, buildRunDetail, buildTrace } from "../core/evidence-service";
import { listAuditEvents, listRunSummaries, loadRun } from "../core/run-store";
import type { Db } from "../db/connection";
import { sendError } from "../http-errors";

interface Deps {
  config: AppConfig;
  db: Db;
  plane: ControlPlane;
  sessions: SessionStore;
}

const ListQuerySchema = z
  .object({
    state: RunStateSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    before: z.iso.datetime().optional(),
  })
  .strict();

const HEARTBEAT_MS = 15_000;
const POLL_MS = 1_000;

export function registerRunRoutes(app: FastifyInstance, deps: Deps): void {
  const { config, db, plane, sessions } = deps;
  const read = accessGuard("read", config, sessions);
  const operator = accessGuard("operator", config, sessions);

  const runId = (request: FastifyRequest, reply: FastifyReply): string | null => {
    const id = UuidSchema.safeParse((request.params as { id?: string }).id);
    if (!id.success || !loadRun(db, id.data)) {
      sendError(request, reply, "NOT_FOUND", "run not found");
      return null;
    }
    return id.data;
  };

  app.get("/api/v1/sandbox/fixtures", { preHandler: read }, async () => ({ fixtures: plane.runs.listScenarios() }));

  app.post("/api/v1/sandbox/runs", { preHandler: operator }, async (request, reply) => {
    if (config.mode !== "sandbox") return sendError(request, reply, "FORBIDDEN", "sandbox runs are disabled in github mode");
    const body = SandboxRunRequestSchema.safeParse(request.body);
    if (!body.success) return sendError(request, reply, "INVALID_INPUT", "expected {\"fixtureId\": string}");
    const result = await plane.runs.createSandboxRun(body.data.fixtureId);
    return reply.code(202).send(result);
  });

  app.get("/api/v1/runs", { preHandler: read }, async (request, reply) => {
    const query = ListQuerySchema.safeParse(request.query);
    if (!query.success) return sendError(request, reply, "INVALID_INPUT", "invalid query");
    const runs = listRunSummaries(db, {
      limit: query.data.limit,
      ...(query.data.state ? { state: query.data.state } : {}),
      ...(query.data.before ? { before: query.data.before } : {}),
    });
    const last = runs.at(-1);
    const lastCreated = last ? loadRun(db, last.id)?.createdAt : undefined;
    return { runs, nextBefore: runs.length === query.data.limit ? (lastCreated ?? null) : null };
  });

  app.get("/api/v1/runs/:id", { preHandler: read }, async (request, reply) => {
    const id = runId(request, reply);
    if (!id) return reply;
    return buildRunDetail(db, id);
  });

  app.get("/api/v1/runs/:id/evidence", { preHandler: read }, async (request, reply) => {
    const id = runId(request, reply);
    if (!id) return reply;
    return buildEvidence(db, config, id);
  });

  app.get("/api/v1/runs/:id/trace", { preHandler: read }, async (request, reply) => {
    const id = runId(request, reply);
    if (!id) return reply;
    return reply.type("application/x-ndjson; charset=utf-8").send(buildTrace(db, id));
  });

  app.post("/api/v1/runs/:id/cancel", { preHandler: operator }, async (request, reply) => {
    const id = runId(request, reply);
    if (!id) return reply;
    await plane.stop.cancelRun(id, "operator");
    return reply.code(202).send({ runId: id, cancelRequested: true, state: loadRun(db, id)?.state });
  });

  app.post("/api/v1/runs/:id/retry", { preHandler: operator }, async (request, reply) => {
    const id = runId(request, reply);
    if (!id) return reply;
    return reply.code(202).send(await plane.runs.retry(id));
  });

  /**
   * SSE: id = audit seq. Replays everything after Last-Event-ID, then streams new events as they
   * are persisted (notifier signal plus a 1 s poll as a fallback). Events are read from the
   * database, so nothing is streamed before it is stored.
   */
  app.get("/api/v1/runs/:id/events", { preHandler: read }, async (request, reply) => {
    const id = runId(request, reply);
    if (!id) return reply;
    const header = request.headers["last-event-id"];
    let cursor = Number.parseInt(Array.isArray(header) ? (header[0] ?? "0") : (header ?? "0"), 10);
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-request-id": request.id,
    });
    res.write("retry: 2000\n\n");

    let closed = false;
    const flush = () => {
      if (closed) return;
      try {
        for (const event of listAuditEvents(db, id, cursor)) {
          res.write(`id: ${event.seq}\nevent: audit\ndata: ${JSON.stringify(event)}\n\n`);
          cursor = event.seq;
        }
      } catch {
        // Database closing (shutdown) or client gone: end the stream; the client reconnects.
        closed = true;
        res.end();
      }
    };
    flush();
    const unsubscribe = plane.notifier.subscribe(flush);
    const poll = setInterval(flush, POLL_MS);
    const heartbeat = setInterval(() => !closed && res.write(": keep-alive\n\n"), HEARTBEAT_MS);
    poll.unref();
    heartbeat.unref();
    request.raw.on("close", () => {
      closed = true;
      unsubscribe();
      clearInterval(poll);
      clearInterval(heartbeat);
    });
    return reply;
  });
}
