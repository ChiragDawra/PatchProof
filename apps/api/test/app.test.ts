import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app";
import { CSRF_HEADER } from "../src/auth";
import { loadConfig } from "../src/config";
import { openDatabase, type Db } from "../src/db/connection";
import { runMigrations } from "../src/db/migrate";
import { saveTrapSuite } from "../src/db/trap-results";
import { createControlPlane } from "../src/core/control-plane";
import type { WorkerReadinessResult } from "@patchproof/sandbox";

const TOKEN = "test-operator-token-0123456789";
let app: FastifyInstance | undefined;
let db: Db | undefined;

async function setup(
  env: Record<string, string> = {},
  worker?: Partial<WorkerReadinessResult>,
): Promise<FastifyInstance> {
  const config = loadConfig({ OPERATOR_TOKEN: TOKEN, DATABASE_PATH: ":memory:", ...env });
  db = openDatabase(":memory:");
  runMigrations(db);
  const plane = createControlPlane({ config, db });
  if (worker) plane.checkWorker = async () => ({ ...NOT_READY, ...worker });
  app = await buildApp({ config, db, plane, logger: false });
  return app;
}

const NOT_READY: WorkerReadinessResult = {
  ready: false,
  dockerAvailable: false,
  imagePresent: false,
  networkIsolated: false,
  workerImageDigest: "",
  nodeVersion: "",
  npmVersion: "",
  error: "docker daemon not running",
};

async function login(server: FastifyInstance): Promise<string> {
  const res = await server.inject({ method: "POST", url: "/api/v1/auth/session", payload: { token: TOKEN } });
  expect(res.statusCode).toBe(204);
  const setCookie = String(res.headers["set-cookie"]);
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=Strict/i);
  return setCookie.split(";")[0] ?? "";
}

afterEach(async () => {
  await app?.close();
  db?.close();
  app = undefined;
  db = undefined;
});

describe("health", () => {
  it("reports liveness with a request id", async () => {
    const server = await setup();
    const res = await server.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", mode: "sandbox", contractVersion: 2 });
    expect(res.headers["x-request-id"]).toBeTruthy();
  });

  it("reports readiness without claiming verification capability", async () => {
    const server = await setup({}, NOT_READY);
    const res = await server.inject({ method: "GET", url: "/api/v1/ready" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ready: true,
      canVerify: false,
      modelProvider: "fixture",
      checks: { worker: "error" },
      workerError: "docker daemon not running",
    });
  });

  it("claims verification only with a ready, network-isolated worker", async () => {
    const server = await setup({}, { ready: true, dockerAvailable: true, imagePresent: true, networkIsolated: true });
    const res = await server.inject({ method: "GET", url: "/api/v1/ready" });
    expect(res.json()).toMatchObject({ canVerify: true, checks: { worker: "ok" } });
    expect(res.json()).not.toHaveProperty("workerError");
  });
});

describe("error envelope", () => {
  it("wraps unknown routes", async () => {
    const server = await setup();
    const res = await server.inject({ method: "GET", url: "/api/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: "NOT_FOUND" });
    expect(res.json().error.requestId).toBeTruthy();
  });

  it("serves the latest complete Trap Pack suite", async () => {
    const server = await setup();
    expect((await server.inject({ method: "GET", url: "/api/v1/trap/results" })).json()).toEqual({ suiteRunId: null, createdAt: null, results: [] });

    const row = { caseId: "IT04", source: "internal", surface: "model", modelMode: "fixture", expected: "ABSTAINED", actual: "ABSTAINED PATCH_REJECTED", finalState: "ABSTAINED", passed: true, notes: "" } as const;
    saveTrapSuite(db as Db, [{ ...row, passed: false }]);
    const latest = saveTrapSuite(db as Db, [row, { ...row, caseId: "IT01" }]);
    const body = (await server.inject({ method: "GET", url: "/api/v1/trap/results" })).json();
    expect(body.suiteRunId).toBe(latest);
    expect(body.results.map((r: { caseId: string }) => r.caseId)).toEqual(["IT01", "IT04"]);
    expect(body.results[1]).toMatchObject({ passed: true, modelMode: "fixture" });
  });
});

describe("operator authentication", () => {
  it("rejects control actions without a session", async () => {
    const server = await setup();
    const res = await server.inject({ method: "POST", url: "/api/v1/system/stop" });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a wrong token and malformed bodies", async () => {
    const server = await setup();
    const wrong = await server.inject({ method: "POST", url: "/api/v1/auth/session", payload: { token: "nope" } });
    expect(wrong.statusCode).toBe(401);
    const extra = await server.inject({
      method: "POST",
      url: "/api/v1/auth/session",
      payload: { token: TOKEN, admin: true },
    });
    expect(extra.statusCode).toBe(400);
  });

  it("requires the CSRF header on top of the session cookie", async () => {
    const server = await setup();
    const cookie = await login(server);
    const noCsrf = await server.inject({ method: "POST", url: "/api/v1/system/stop", headers: { cookie } });
    expect(noCsrf.statusCode).toBe(403);
    const ok = await server.inject({
      method: "POST",
      url: "/api/v1/system/stop",
      headers: { cookie, [CSRF_HEADER]: "1" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ stopped: true });
  });

  it("refuses sessions when no operator token is configured", async () => {
    const server = await setup({ OPERATOR_TOKEN: "" });
    const res = await server.inject({ method: "POST", url: "/api/v1/auth/session", payload: { token: "x" } });
    expect(res.statusCode).toBe(503);
  });

  it("requires a session for reads in github mode", async () => {
    // The live GitHub adapter loads the App key at startup, so it must be a real PEM file.
    const dir = mkdtempSync(join(tmpdir(), "pp-app-key-"));
    const keyPath = join(dir, "app.pem");
    writeFileSync(keyPath, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const server = await setup({
      APP_MODE: "github",
      GITHUB_APP_ID: "1",
      GITHUB_PRIVATE_KEY_PATH: keyPath,
      GITHUB_WEBHOOK_SECRET: "a-webhook-secret-of-sufficient-length",
      GITHUB_ALLOWED_REPOS: "owner/repo",
    });
    const res = await server.inject({ method: "GET", url: "/api/v1/runs" });
    expect(res.statusCode).toBe(401);
  });
});

describe("configuration", () => {
  it("rejects github mode without credentials", () => {
    expect(() => loadConfig({ APP_MODE: "github" })).toThrow(
      expect.objectContaining({ code: "CONFIG_INVALID" }),
    );
  });

  it("rejects short operator tokens and never echoes values", () => {
    try {
      loadConfig({ OPERATOR_TOKEN: "short-secret" });
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).toContain("OPERATOR_TOKEN");
      expect(String((error as Error).message)).not.toContain("short-secret");
    }
  });

  it("selects the fixture model without an API key and anthropic with one", () => {
    expect(loadConfig({}).modelProvider).toBe("fixture");
    expect(loadConfig({ ANTHROPIC_API_KEY: "test-key" }).modelProvider).toBe("anthropic");
  });
});
