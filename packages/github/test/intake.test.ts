import { createHmac } from "node:crypto";
import type { NormalizedAlert } from "@patchproof/contracts";
import { describe, expect, it, vi } from "vitest";
import { AlertPoller, branchTargetsPackage, normalizeAlert, WebhookIntake } from "../src";
import { rawAlert, REPO } from "./fake-github";

const signal = new AbortController().signal;
const SECRET = "s".repeat(32);
const repository = { id: 42, name: "demo", owner: { login: "octo" }, default_branch: "main" };

function delivery(event: string, payload: unknown, id = "d-1", secret = SECRET) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  return {
    rawBody,
    headers: {
      "x-github-event": event,
      "x-github-delivery": id,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
    },
  };
}

function normalized(number = 1, over: Record<string, unknown> = {}): NormalizedAlert {
  const result = normalizeAlert(rawAlert(number, over), REPO, {
    trigger: "poller",
    deliveryId: `poll:${number}:x`,
  });
  if (!result.ok) throw new Error(result.reason);
  return result.alert;
}

const intake = (alerts: NormalizedAlert[] = []) =>
  new WebhookIntake({
    secret: SECRET,
    isAllowedRepo: (o, n) => `${o}/${n}` === "octo/demo",
    listOpenAlerts: async () => alerts,
  });

const alertPayload = { action: "created", alert: rawAlert(), repository, installation: { id: 7 } };

describe("webhooks", () => {
  it("T21 rejects an invalid signature with 401", async () => {
    const result = await intake().handle(
      delivery("dependabot_alert", alertPayload, "d", "wrong-secret"),
      signal,
    );
    expect(result.status).toBe(401);
    const tampered = delivery("dependabot_alert", alertPayload);
    tampered.rawBody = Buffer.from(tampered.rawBody.toString().replace("high", "low"));
    expect((await intake().handle(tampered, signal)).status).toBe(401);
    expect(
      (await intake().handle({ rawBody: Buffer.from("{}"), headers: {} }, signal)).status,
    ).toBe(401);
  });

  it("T22 returns a normalized alert for a valid delivery", async () => {
    const result = await intake().handle(delivery("dependabot_alert", alertPayload), signal);
    expect(result).toMatchObject({
      status: 202,
      alerts: [
        {
          trigger: "dependabot_alert",
          deliveryId: "d-1",
          advisoryId: "GHSA-35jh-r3h4-6jhm",
          aliases: ["CVE-2021-23337"],
          packageName: "lodash",
          firstPatchedVersion: "4.17.21",
          severity: "HIGH",
          synthetic: false,
          repo: { id: REPO.id, installationId: "7", mode: "github" },
        },
      ],
    });
  });

  it("T23 ignores a duplicate delivery, and accepts it again after forget()", async () => {
    const hooks = intake();
    await hooks.handle(delivery("dependabot_alert", alertPayload), signal);
    expect(await hooks.handle(delivery("dependabot_alert", alertPayload), signal)).toMatchObject({
      alerts: [],
    });
    hooks.forget("d-1");
    expect(await hooks.handle(delivery("dependabot_alert", alertPayload), signal)).toMatchObject({
      alerts: [{ deliveryId: "d-1" }],
    });
  });

  it("ignores other repositories, actions and ecosystems", async () => {
    for (const payload of [
      { ...alertPayload, repository: { ...repository, name: "other" } },
      { ...alertPayload, action: "dismissed" },
      {
        ...alertPayload,
        alert: rawAlert(1, { dependency: { package: { ecosystem: "pip", name: "x" } } }),
      },
    ]) {
      expect(await intake().handle(delivery("dependabot_alert", payload), signal)).toMatchObject({
        alerts: [],
      });
    }
  });

  it("maps a failed Dependabot check suite to the matching open alert", async () => {
    const payload = {
      action: "completed",
      repository,
      check_suite: {
        conclusion: "failure",
        head_branch: "dependabot/npm_and_yarn/lodash-4.17.21",
        pull_requests: [{ number: 9 }],
      },
    };
    expect(
      await intake([normalized()]).handle(delivery("check_suite", payload), signal),
    ).toMatchObject({
      alerts: [{ trigger: "dependabot_pr_failure", dependabotPrNumber: 9 }],
    });
    expect(branchTargetsPackage("dependabot/npm_and_yarn/lodash-es-4.17.21", "lodash")).toBe(false);
    expect(branchTargetsPackage("dependabot/npm_and_yarn/babel/core-7.0.1", "@babel/core")).toBe(
      true,
    );
  });

  it("skips alerts for manifests below the root", () => {
    const nested = rawAlert(1, {
      dependency: {
        package: { ecosystem: "npm", name: "lodash" },
        manifest_path: "web/package-lock.json",
      },
    });
    expect(normalizeAlert(nested, REPO, { trigger: "poller", deliveryId: "p" }).ok).toBe(false);
  });
});

describe("poller", () => {
  const poller = (over: Partial<ConstructorParameters<typeof AlertPoller>[0]> = {}) => {
    const onAlert = vi.fn(async (_alert: NormalizedAlert) => undefined);
    const instance = new AlertPoller({
      listRepos: async () => [REPO],
      listOpenAlerts: async () => [
        normalized(1, { security_advisory: { ghsa_id: "GHSA-low", severity: "low" } }),
        normalized(2),
      ],
      onAlert,
      isStopped: () => false,
      intervalMs: 1000,
      ...over,
    });
    return { instance, onAlert };
  };

  it("delivers in severity order and only once", async () => {
    const { instance, onAlert } = poller();
    expect(await instance.tick()).toBe(2);
    expect(await instance.tick()).toBe(0);
    expect(onAlert.mock.calls.map(([a]) => a.severity)).toEqual(["HIGH", "LOW"]);
  });

  it("refuses work while stopped", async () => {
    const { instance, onAlert } = poller({ isStopped: () => true });
    expect(await instance.tick()).toBe(0);
    expect(onAlert).not.toHaveBeenCalled();
  });

  it("offers a rejected alert again", async () => {
    let fail = true;
    const { instance } = poller({
      onAlert: async () => {
        if (fail) throw new Error("database busy");
      },
    });
    expect(await instance.tick()).toBe(0);
    expect(instance.status().lastErrorCode).toBe("INTERNAL_ERROR");
    fail = false;
    expect(await instance.tick()).toBe(2);
  });
});
