import { PatchProofError } from "@patchproof/contracts";
import { WebhookIntake } from "@patchproof/github";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config";
import { LiveAdapterResolver } from "../core/adapters";
import type { ControlPlane } from "../core/control-plane";
import { sendError } from "../http-errors";

/**
 * POST /api/v1/webhooks/github (work packages S2 + C6). The signature is checked over the exact
 * bytes GitHub sent, so this route parses its own raw body in an encapsulated scope.
 */
export async function registerWebhookRoutes(
  app: FastifyInstance,
  deps: { config: AppConfig; plane: ControlPlane },
): Promise<void> {
  const { config, plane } = deps;
  const secret = config.raw.GITHUB_WEBHOOK_SECRET;
  const allowed = new Set(config.raw.GITHUB_ALLOWED_REPOS.map((r) => r.toLowerCase()));
  const resolver = plane.resolver;
  const intake = secret
    ? new WebhookIntake({
        secret,
        isAllowedRepo: (owner, name) => allowed.has(`${owner}/${name}`.toLowerCase()),
        listOpenAlerts: async (repo, signal) => {
          if (resolver instanceof LiveAdapterResolver) return resolver.github.listOpenAlerts(repo, signal);
          throw new PatchProofError("FORBIDDEN", "check_suite events need github mode");
        },
      })
    : null;

  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    scope.post("/api/v1/webhooks/github", async (request, reply) => {
      if (!intake) return sendError(request, reply, "FORBIDDEN", "webhook intake is not configured", 503);
      const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const result = await intake.handle({ rawBody, headers: request.headers }, AbortSignal.timeout(30_000));
      if (result.status !== 202) return sendError(request, reply, result.code, result.reason, result.status);

      const runIds: string[] = [];
      for (const alert of result.alerts) {
        try {
          runIds.push((await plane.runs.intake(alert)).runId);
        } catch (error) {
          // Let GitHub's redelivery try again instead of remembering a delivery we did not take.
          intake.forget(alert.deliveryId);
          throw error;
        }
      }
      return reply.code(202).send({ runIds, ...(result.ignored ? { ignored: result.ignored } : {}) });
    });
  });
}
