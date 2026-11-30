import {
  NormalizedAlertSchema,
  PatchProofError,
  type NormalizedAlert,
  type RepoRef,
  type Severity,
  type TriggerType,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { z } from "zod";

/** The Dependabot alert fields PatchProof reads (REST and webhook payloads share them). */
export const DependabotAlertSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "dismissed", "fixed", "auto_dismissed"]),
  updated_at: z.string().min(1),
  dependency: z.object({
    package: z.object({ ecosystem: z.string(), name: z.string() }),
    manifest_path: z.string().optional(),
  }),
  security_advisory: z.object({
    ghsa_id: z.string().min(1),
    cve_id: z.string().nullish(),
    severity: z.string(),
    identifiers: z.array(z.object({ type: z.string(), value: z.string() })).optional(),
  }),
  security_vulnerability: z.object({
    vulnerable_version_range: z.string().min(1),
    first_patched_version: z.object({ identifier: z.string() }).nullish(),
  }),
});
export type DependabotAlert = z.infer<typeof DependabotAlertSchema>;

const ROOT_MANIFESTS = new Set(["package.json", "package-lock.json"]);

/** Stable UUID for a repository, so the same GitHub repo always maps to the same RepoRef.id. */
export function repoUuid(providerRepoId: string): string {
  const h = sha256Hex(`patchproof-repo:${providerRepoId}`);
  const variant = ((Number.parseInt(h[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function severityOf(value: string): Severity {
  const upper = value.toUpperCase();
  if (upper === "MODERATE") return "MEDIUM";
  return upper === "LOW" || upper === "MEDIUM" || upper === "HIGH" || upper === "CRITICAL"
    ? upper
    : "UNKNOWN";
}

export type Normalized = { ok: true; alert: NormalizedAlert } | { ok: false; reason: string };

export function normalizeAlert(
  raw: unknown,
  repo: RepoRef,
  source: { trigger: TriggerType; deliveryId: string; dependabotPrNumber?: number },
): Normalized {
  const parsed = DependabotAlertSchema.safeParse(raw);
  if (!parsed.success)
    return { ok: false, reason: "alert payload does not match the expected shape" };
  const {
    number,
    dependency,
    security_advisory: advisory,
    security_vulnerability: vuln,
  } = parsed.data;
  if (parsed.data.state !== "open") return { ok: false, reason: `alert is ${parsed.data.state}` };
  if (dependency.package.ecosystem !== "npm")
    return { ok: false, reason: "only npm alerts are supported" };
  if (dependency.manifest_path && !ROOT_MANIFESTS.has(dependency.manifest_path)) {
    return { ok: false, reason: "only the root package.json is supported" };
  }
  const aliases = [
    ...new Set(
      [advisory.cve_id, ...(advisory.identifiers ?? []).map((i) => i.value)].filter(
        (v): v is string => typeof v === "string" && v !== advisory.ghsa_id,
      ),
    ),
  ];
  const alert = NormalizedAlertSchema.safeParse({
    schemaVersion: 2,
    trigger: source.trigger,
    deliveryId: source.deliveryId,
    externalAlertId: String(number),
    repo,
    advisoryId: advisory.ghsa_id,
    aliases,
    packageName: dependency.package.name,
    ecosystem: "npm",
    vulnerableRange: vuln.vulnerable_version_range,
    firstPatchedVersion: vuln.first_patched_version?.identifier ?? null,
    severity: severityOf(advisory.severity),
    ...(source.dependabotPrNumber ? { dependabotPrNumber: source.dependabotPrNumber } : {}),
    synthetic: false,
  });
  return alert.success
    ? { ok: true, alert: alert.data }
    : { ok: false, reason: "alert fields failed validation" };
}

export function pollDeliveryId(alert: Pick<DependabotAlert, "number" | "updated_at">): string {
  return `poll:${alert.number}:${alert.updated_at}`;
}

export function repoRefFromPayload(raw: unknown, installationId?: string): RepoRef {
  const parsed = z
    .object({
      id: z.number().int().positive(),
      name: z.string().min(1),
      owner: z.object({ login: z.string().min(1) }),
      default_branch: z.string().min(1),
    })
    .safeParse(raw);
  if (!parsed.success)
    throw new PatchProofError("INVALID_ALERT", "repository payload is missing required fields");
  const providerRepoId = String(parsed.data.id);
  return {
    id: repoUuid(providerRepoId),
    providerRepoId,
    owner: parsed.data.owner.login,
    name: parsed.data.name,
    defaultBranch: parsed.data.default_branch,
    ...(installationId ? { installationId } : {}),
    mode: "github",
  };
}

/**
 * Dependabot branches look like dependabot/npm_and_yarn/<pkg>-<version>, with scoped packages as
 * "@scope/name-<version>" or "scope/name-<version>". Grouped updates do not match.
 */
export function branchTargetsPackage(branch: string, packageName: string): boolean {
  const prefix = "dependabot/npm_and_yarn/";
  if (!branch.startsWith(prefix)) return false;
  const rest = branch.slice(prefix.length);
  return [packageName, packageName.replace(/^@/, "")].some(
    (name) => rest.startsWith(`${name}-`) && /^\d[\w.+-]*$/.test(rest.slice(name.length + 1)),
  );
}
