import { createHmac, timingSafeEqual } from "node:crypto";
import {
  PatchProofError,
  throwIfAborted,
  type NormalizedAlert,
  type RepoRef,
} from "@patchproof/contracts";
import { z } from "zod";
import { branchTargetsPackage, normalizeAlert, repoRefFromPayload } from "./normalize-alert";

export function verifyWebhookSignature(
  rawBody: Uint8Array,
  header: string | undefined,
  secret: string,
): boolean {
  if (!secret || !header || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(header.slice("sha256=".length), "hex"));
}

export interface WebhookInput {
  /** The exact bytes GitHub sent. Re-serialized JSON will not verify. */
  rawBody: Uint8Array;
  headers: Readonly<Record<string, string | string[] | undefined>>;
}

export type WebhookResult =
  | { status: 401; code: "UNAUTHORIZED"; reason: string }
  | { status: 400; code: "INVALID_INPUT"; reason: string }
  | { status: 202; alerts: NormalizedAlert[]; ignored?: string };

export interface WebhookDeps {
  secret: string;
  isAllowedRepo: (owner: string, name: string) => boolean;
  /** Needed only for check_suite: open alerts of the repository whose Dependabot PR went red. */
  listOpenAlerts: (repo: RepoRef, signal: AbortSignal) => Promise<NormalizedAlert[]>;
}

const ALERT_ACTIONS = new Set(["created", "reintroduced"]);
const MAX_REMEMBERED = 1_000;
const SEVERITY_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];

const CheckSuiteSchema = z.object({
  conclusion: z.string().nullable(),
  head_branch: z.string().nullable(),
  pull_requests: z.array(z.object({ number: z.number().int().positive() })).default([]),
});

/**
 * Signed webhook intake (work package S2). The signature is checked before the body is parsed.
 * A delivery id that was already accepted yields no alerts; run-level dedup in the control plane
 * is the second layer.
 */
export class WebhookIntake {
  private readonly seen = new Set<string>();

  constructor(private readonly deps: WebhookDeps) {}

  async handle(input: WebhookInput, signal: AbortSignal): Promise<WebhookResult> {
    throwIfAborted(signal, "webhook intake");
    const header = (name: string) => {
      const value = input.headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    if (!verifyWebhookSignature(input.rawBody, header("x-hub-signature-256"), this.deps.secret)) {
      return { status: 401, code: "UNAUTHORIZED", reason: "invalid webhook signature" };
    }
    const event = header("x-github-event");
    const deliveryId = header("x-github-delivery");
    if (!event || !deliveryId)
      return { status: 400, code: "INVALID_INPUT", reason: "missing GitHub headers" };
    if (this.seen.has(deliveryId)) return ignore("duplicate delivery");

    let payload: Record<string, unknown>;
    try {
      const json: unknown = JSON.parse(Buffer.from(input.rawBody).toString("utf8"));
      if (typeof json !== "object" || json === null) throw new Error("not an object");
      payload = json as Record<string, unknown>;
    } catch {
      return { status: 400, code: "INVALID_INPUT", reason: "body is not a JSON object" };
    }
    if (event !== "dependabot_alert" && event !== "check_suite")
      return ignore("event is not handled");

    let repo: RepoRef;
    try {
      const installation = (payload.installation as { id?: unknown } | undefined)?.id;
      repo = repoRefFromPayload(
        payload.repository,
        typeof installation === "number" ? String(installation) : undefined,
      );
    } catch (error) {
      if (error instanceof PatchProofError)
        return { status: 400, code: "INVALID_INPUT", reason: error.message };
      throw error;
    }
    if (!this.deps.isAllowedRepo(repo.owner, repo.name))
      return ignore("repository is not allowlisted");

    const result =
      event === "dependabot_alert"
        ? this.fromAlert(payload, repo, deliveryId)
        : await this.fromCheckSuite(payload, repo, deliveryId, signal);
    // Remember only after processing succeeded, so a redelivery can recover from a failure.
    this.remember(deliveryId);
    return result;
  }

  /** Call when the control plane could not store the alerts, so GitHub's redelivery is accepted. */
  forget(deliveryId: string): void {
    this.seen.delete(deliveryId);
  }

  private fromAlert(
    payload: Record<string, unknown>,
    repo: RepoRef,
    deliveryId: string,
  ): WebhookResult {
    if (typeof payload.action !== "string" || !ALERT_ACTIONS.has(payload.action))
      return ignore("alert action is not handled");
    const normalized = normalizeAlert(payload.alert, repo, {
      trigger: "dependabot_alert",
      deliveryId,
    });
    return normalized.ok ? { status: 202, alerts: [normalized.alert] } : ignore(normalized.reason);
  }

  private async fromCheckSuite(
    payload: Record<string, unknown>,
    repo: RepoRef,
    deliveryId: string,
    signal: AbortSignal,
  ): Promise<WebhookResult> {
    const suite = CheckSuiteSchema.safeParse(payload.check_suite);
    if (payload.action !== "completed" || !suite.success || suite.data.conclusion !== "failure") {
      return ignore("not a failed check suite");
    }
    const branch = suite.data.head_branch;
    if (!branch?.startsWith("dependabot/npm_and_yarn/"))
      return ignore("not a Dependabot npm branch");
    const matches = (await this.deps.listOpenAlerts(repo, signal))
      .filter((a) => branchTargetsPackage(branch, a.packageName))
      .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
    const match = matches[0];
    if (!match) return ignore("no open alert matches the branch");
    const prNumber = suite.data.pull_requests[0]?.number;
    return {
      status: 202,
      alerts: [
        {
          ...match,
          trigger: "dependabot_pr_failure",
          deliveryId,
          ...(prNumber ? { dependabotPrNumber: prNumber } : {}),
        },
      ],
    };
  }

  private remember(deliveryId: string): void {
    this.seen.add(deliveryId);
    if (this.seen.size > MAX_REMEMBERED) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }
}

function ignore(reason: string): WebhookResult {
  return { status: 202, alerts: [], ignored: reason };
}
