import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ContentStore } from "@patchproof/contracts";
import { buildApp } from "../src/app";
import type { AppConfig } from "../src/config";
import { SandboxAdapterResolver, type AdapterResolver } from "../src/core/adapters";
import { SANDBOX_SCENARIOS, scenarioRepo } from "../src/core/sandbox-scenarios";
import { createTestPlane, type TestPlane } from "./helpers";

const SECRET = "w".repeat(32);

const payload = {
  action: "created",
  installation: { id: 7 },
  repository: { id: 42, name: "demo", owner: { login: "octo" }, default_branch: "main" },
  alert: {
    number: 1,
    state: "open",
    updated_at: "2026-11-29T00:00:00Z",
    dependency: { package: { ecosystem: "npm", name: "lodash" }, manifest_path: "package-lock.json" },
    security_advisory: { ghsa_id: "GHSA-35jh-r3h4-6jhm", cve_id: "CVE-2021-23337", severity: "high", identifiers: [] },
    security_vulnerability: { vulnerable_version_range: "< 4.17.21", first_patched_version: { identifier: "4.17.21" } },
  },
};

function signed(body: string, secret = SECRET) {
  return {
    "content-type": "application/json",
    "x-github-event": "dependabot_alert",
    "x-github-delivery": "delivery-1",
    "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  };
}

/** Routes every repository to the smoke scenario so intake can resolve a base SHA offline. */
function smokeFor(config: AppConfig, store: ContentStore): AdapterResolver {
  const inner = new SandboxAdapterResolver(config, store);
  const smoke = SANDBOX_SCENARIOS.smoke;
  if (!smoke) throw new Error("smoke scenario missing");
  return { forRepo: () => inner.forRepo(scenarioRepo(smoke)) };
}

let app: FastifyInstance | undefined;
let plane: TestPlane | undefined;
afterEach(async () => {
  await app?.close();
  plane?.db.close();
  app = undefined;
  plane = undefined;
});

async function setup(env: Record<string, string>) {
  plane = createTestPlane(env, smokeFor);
  app = await buildApp({ config: plane.config, db: plane.db, plane: plane.plane, logger: false });
  return { app, db: plane.db };
}

const runCount = (db: TestPlane["db"]) => (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
const post = (server: FastifyInstance, body: string, headers: Record<string, string>) =>
  server.inject({ method: "POST", url: "/api/v1/webhooks/github", payload: body, headers });

describe("POST /api/v1/webhooks/github", () => {
  it("answers 503 when no webhook secret is configured", async () => {
    const { app } = await setup({});
    expect((await post(app, "{}", { "content-type": "application/json" })).statusCode).toBe(503);
  });

  it("IT08: rejects a bad signature with 401 and creates no run", async () => {
    const { app, db } = await setup({ GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_ALLOWED_REPOS: "octo/demo" });
    const body = JSON.stringify(payload);
    const res = await post(app, body, signed(body, "x".repeat(32)));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
    expect(runCount(db)).toBe(0);
  });

  it("queues exactly one run for a valid alert, even when redelivered", async () => {
    const { app, db } = await setup({ GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_ALLOWED_REPOS: "octo/demo" });
    const body = JSON.stringify(payload);
    const first = await post(app, body, signed(body));
    expect(first.statusCode).toBe(202);
    expect(first.json().runIds).toHaveLength(1);
    expect((await post(app, body, signed(body))).statusCode).toBe(202);
    expect(runCount(db)).toBe(1);
  });

  it("ignores repositories outside the allowlist", async () => {
    const { app, db } = await setup({ GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_ALLOWED_REPOS: "someone/else" });
    const body = JSON.stringify(payload);
    expect((await post(app, body, signed(body))).statusCode).toBeLessThan(500);
    expect(runCount(db)).toBe(0);
  });
});
