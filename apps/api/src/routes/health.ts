import { CONTRACT_VERSION } from "@patchproof/contracts";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config";
import type { ControlPlane } from "../core/control-plane";
import type { Db } from "../db/connection";
import { pendingMigrations } from "../db/migrate";
import type { WorkerReadinessResult } from "@patchproof/sandbox";

type CheckStatus = "ok" | "error" | "unchecked" | "not_applicable";

export function registerHealthRoutes(app: FastifyInstance, deps: { config: AppConfig; db: Db; plane: ControlPlane }): void {
  app.get("/api/v1/health", async () => ({
    status: "ok",
    mode: deps.config.mode,
    contractVersion: CONTRACT_VERSION,
  }));

  app.get("/api/v1/ready", async (_request, reply) => {
    const worker = await checkWorker(deps.plane);
    const checks: Record<string, CheckStatus> = {
      database: checkDatabase(deps.db),
      // Image present and exec container has no network (docs/SAFETY.md).
      worker: worker === null ? "not_applicable" : worker.ready ? "ok" : "error",
      // OSV / registry reachability is checked per run, never assumed here.
      knowledge: "unchecked",
      github: deps.config.mode === "github" ? "unchecked" : "not_applicable",
    };
    const ready = checks.database === "ok";
    return reply.code(ready ? 200 : 503).send({
      ready,
      // Independent verification is possible only with a ready, isolated worker.
      canVerify: worker?.ready === true,
      mode: deps.config.mode,
      modelProvider: deps.config.modelProvider,
      checks,
      ...(worker && !worker.ready ? { workerError: (worker.error ?? "worker not ready").slice(0, 300) } : {}),
    });
  });
}

async function checkWorker(plane: ControlPlane): Promise<WorkerReadinessResult | null> {
  try {
    return await (plane.checkWorker(AbortSignal.timeout(10_000)) ?? null);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ready: false, dockerAvailable: false, imagePresent: false, networkIsolated: false, workerImageDigest: "", nodeVersion: "", npmVersion: "", error: message };
  }
}

function checkDatabase(db: Db): CheckStatus {
  try {
    db.prepare("SELECT 1").get();
    return pendingMigrations(db).length === 0 ? "ok" : "error";
  } catch {
    return "error";
  }
}
