import type {
  NormalizedAlert,
  OsvVuln,
  Packument,
  Severity,
  TriageDecision,
} from "@patchproof/contracts";
import semver from "semver";
import { isAffected } from "./osv";

const SEVERITY_SCORE: Record<Severity, number> = {
  CRITICAL: 100,
  HIGH: 75,
  MEDIUM: 50,
  LOW: 25,
  UNKNOWN: 10,
};
const MAX_REJECTED = 100;

/** Exact, caret or tilde on a plain version. Everything else is unsupported. */
const SUPPORTED_SPEC = /^(\^|~)?v?\d+(\.\d+){0,2}(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

export function isSupportedSpec(spec: string): boolean {
  const trimmed = spec.trim();
  return SUPPORTED_SPEC.test(trimmed) && semver.validRange(trimmed) !== null;
}

/** Keeps the operator: ^ stays ^, ~ stays ~, exact stays exact. */
export function rewriteSpec(declaredSpec: string, version: string): string {
  const operator = /^\s*(\^|~)/.exec(declaredSpec)?.[1] ?? "";
  return `${operator}${version}`;
}

/** GitHub ranges look like ">= 1.0.0, < 1.2.3" or "= 2.0.0". Returns null if unreadable. */
export function githubRange(range: string): string | null {
  const converted = range
    .split(",")
    .map((part) => part.trim().replace(/^(>=|<=|>|<|=)\s+/, "$1"))
    .join(" ");
  return semver.validRange(converted);
}

export interface SelectionInput {
  alert: NormalizedAlert;
  resolvedVersion: string;
  declaredSpec: string;
  allowMajor: boolean;
  vulns: OsvVuln[];
  packument: Packument;
}

/** Deterministic version selection (docs/SYSTEM_DESIGN.md section 8). Pure: no I/O. */
export function chooseVersion(input: SelectionInput): TriageDecision {
  const { alert, resolvedVersion, declaredSpec, allowMajor, vulns, packument } = input;
  const pkg = alert.packageName;
  const severity = SEVERITY_SCORE[alert.severity];
  const rejected: TriageDecision["rejectedVersions"] = [];
  const conflicts = new Set<string>();
  const abstain = (reasonCode: NonNullable<TriageDecision["reasonCode"]>): TriageDecision => ({
    eligible: false,
    score: severity,
    reasonCode,
    rejectedVersions: rejected.slice(0, MAX_REJECTED),
    dataConflicts: [...conflicts],
  });

  if (!isSupportedSpec(declaredSpec)) return abstain("UNSUPPORTED_DEPENDENCY");
  if (!semver.valid(resolvedVersion)) return abstain("UNSUPPORTED_DEPENDENCY");

  const alertRange = githubRange(alert.vulnerableRange);
  // An unreadable range cannot be satisfied conservatively.
  if (alertRange === null) return abstain("DATA_CONFLICT_UNRESOLVED");
  const patched = alert.firstPatchedVersion ? semver.valid(alert.firstPatchedVersion) : null;
  const ids = new Set([alert.advisoryId, ...alert.aliases]);
  const triggering = vulns.filter((v) => [v.id, ...v.aliases].some((id) => ids.has(id)));
  if (triggering.length === 0) conflicts.add(`OSV has no record of ${alert.advisoryId} for ${pkg}`);

  /** Does GitHub and OSV agree about the triggering advisory at this version? */
  const compareSources = (version: string) => {
    if (triggering.length === 0) return;
    const osv = triggering.some((v) => isAffected(v, pkg, version));
    const github = semver.satisfies(version, alertRange, { includePrerelease: true });
    if (osv !== github) {
      conflicts.add(
        `${version}: ${osv ? "OSV" : "GitHub"} says affected by ${alert.advisoryId}, ${osv ? "GitHub" : "OSV"} does not`,
      );
    }
  };
  compareSources(resolvedVersion);

  const newer = Object.keys(packument.versions)
    .filter((v) => semver.valid(v) !== null && semver.gt(v, resolvedVersion))
    .sort(semver.compare);

  const safe: string[] = [];
  for (const version of newer) {
    const currentMajorFound = safe.some((v) => semver.major(v) === semver.major(resolvedVersion));
    if (currentMajorFound) break;
    let reason: string | null = null;
    if (semver.prerelease(version)) reason = "prerelease";
    else if (packument.versions[version]?.deprecated !== undefined) reason = "deprecated";
    else {
      compareSources(version);
      const hit = vulns.find((v) => isAffected(v, pkg, version));
      if (hit) reason = `affected by ${hit.id} (OSV)`;
      else if (semver.satisfies(version, alertRange))
        reason = "inside the GitHub alert's vulnerable range";
      else if (patched && semver.lt(version, patched)) {
        reason = `older than the first patched version ${patched}`;
        conflicts.add(
          `${version}: outside the vulnerable range but older than first patched ${patched}`,
        );
      }
    }
    if (reason) rejected.push({ version, reason });
    else safe.push(version);
  }

  const sameMajor = safe.find((v) => semver.major(v) === semver.major(resolvedVersion));
  const selected = sameMajor ?? (allowMajor ? safe[0] : undefined);
  if (!selected) return abstain(safe.length > 0 ? "MAJOR_NOT_ALLOWED" : "NO_SAFE_FIXED_VERSION");

  const majorUpgrade = semver.major(selected) !== semver.major(resolvedVersion);
  return {
    eligible: true,
    // Severity, plus a direct dependency (10) with a fix available (20), minus a major jump (5).
    score: severity + 10 + 20 - (majorUpgrade ? 5 : 0),
    selectedVersion: selected,
    majorUpgrade,
    // Keep the rejections closest to the answer.
    rejectedVersions: rejected.filter((r) => semver.lt(r.version, selected)).slice(-MAX_REJECTED),
    dataConflicts: [...conflicts].slice(0, 20),
  };
}
