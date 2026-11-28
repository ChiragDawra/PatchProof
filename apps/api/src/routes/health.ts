import { CONTRACT_VERSION } from "@patchproof/contracts";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config";
import type { Db } from "../db/connection";
import { pendingMigrations } from "../db/migrate";

type CheckStatus = "ok" | "error" | "unchecked" | "not_applicable";

export function registerHealthRoutes(app: FastifyInstance, deps: { config: AppConfig; db: Db }): void {
  app.get("/api/v1/health", async () => ({
    status: "ok",
    mode: deps.config.mode,
    contractVersion: CONTRACT_VERSION,
  }));

  app.get("/api/v1/ready", async (_request, reply) => {
    const checks: Record<string, CheckStatus> = {
      database: checkDatabase(deps.db),
      // Worker image and exec-container network isolation checks: work package P1.
      worker: "unchecked",
      // OSV / registry reachability: work package S7.
      knowledge: "unchecked",
      github: deps.config.mode === "github" ? "unchecked" : "not_applicable",
    };
    const ready = checks.database === "ok";
    return reply.code(ready ? 200 : 503).send({
      ready,
      // Verification readiness is never assumed: false until the worker check exists and passes.
      canVerify: false,
      mode: deps.config.mode,
      modelProvider: deps.config.modelProvider,
      checks,
    });
  });
}

function checkDatabase(db: Db): CheckStatus {
  try {
    db.prepare("SELECT 1").get();
    return pendingMigrations(db).length === 0 ? "ok" : "error";
  } catch {
    return "error";
  }
}
