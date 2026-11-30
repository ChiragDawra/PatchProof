import {
  canonicalJson,
  OsvVulnSchema,
  PatchProofError,
  throwIfAborted,
  type GateResult,
  type NormalizedAlert,
  type OsvVuln,
  type ScanFinding,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { findPackageInstances, parseLockfile, type ParsedLockfile } from "./lockfile";
import {
  coerceSemver,
  compareSemver,
  gtSemver,
  gteSemver,
  isValidRange,
  parseSemver,
  satisfiesRange,
} from "./semver";

export type OsvScanMode = "osv_live" | "osv_recorded" | "fixture_synthetic";

export interface OsvCassette {
  readonly vulns?: unknown;
  readonly recordedAt?: string;
  readonly sha256?: string;
  readonly osvResponseSha256?: string;
  readonly status?: number;
  readonly error?: string;
  readonly synthetic?: boolean;
}

export interface SameSessionOsvScanInput {
  readonly baselineLockfile: ParsedLockfile | string | unknown;
  readonly candidateLockfile?: ParsedLockfile | string | unknown;
  readonly targetPackage: string;
  readonly alert: NormalizedAlert;
  readonly mode: OsvScanMode;
  readonly cassettes?: OsvCassette | readonly OsvVuln[];
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export interface SameSessionOsvScanResult {
  readonly available: boolean;
  readonly advisoryDataSource: OsvScanMode;
  readonly osvFetchedAt: string;
  readonly osvResponseSha256: string;
  readonly vulns: readonly OsvVuln[];
  readonly baselineFindings: ScanFinding[];
  readonly candidateFindings: ScanFinding[];
  readonly targetPresentGate: GateResult;
  readonly targetRemovedGate?: GateResult;
  readonly noNewVulnerabilitiesGate?: GateResult;
  readonly errorReason?: string;
}

interface OsvVulnRef {
  readonly id: string;
  readonly modified?: string;
}

interface OsvBatchQueryResponse {
  readonly results: ReadonlyArray<{
    readonly vulns?: readonly OsvVulnRef[];
    readonly next_page_token?: string;
  }>;
}

interface OsvSingleQueryResponse {
  readonly vulns?: readonly OsvVulnRef[];
  readonly next_page_token?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOsvVulnRefList(raw: unknown): OsvVulnRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: OsvVulnRef[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || item.id.length === 0) return null;
    if (item.modified !== undefined && typeof item.modified !== "string") return null;
    out.push({
      id: item.id,
      ...(item.modified !== undefined ? { modified: item.modified } : {}),
    });
  }
  return out;
}

function parseOsvBatchQueryResponse(raw: unknown): OsvBatchQueryResponse | null {
  if (!isRecord(raw) || !Array.isArray(raw.results)) return null;
  const results: Array<{ vulns?: OsvVulnRef[]; next_page_token?: string }> = [];
  for (const item of raw.results) {
    if (!isRecord(item)) return null;
    let vulns: OsvVulnRef[] | undefined;
    if (item.vulns !== undefined) {
      const parsedVulns = parseOsvVulnRefList(item.vulns);
      if (!parsedVulns) return null;
      vulns = parsedVulns;
    }
    if (item.next_page_token !== undefined && typeof item.next_page_token !== "string") return null;
    results.push({
      ...(vulns !== undefined ? { vulns } : {}),
      ...(item.next_page_token !== undefined ? { next_page_token: item.next_page_token } : {}),
    });
  }
  return { results };
}

function parseOsvSingleQueryResponse(raw: unknown): OsvSingleQueryResponse | null {
  if (!isRecord(raw)) return null;
  let vulns: OsvVulnRef[] | undefined;
  if (raw.vulns !== undefined) {
    const parsedVulns = parseOsvVulnRefList(raw.vulns);
    if (!parsedVulns) return null;
    vulns = parsedVulns;
  }
  if (raw.next_page_token !== undefined && typeof raw.next_page_token !== "string") return null;
  return {
    ...(vulns !== undefined ? { vulns } : {}),
    ...(raw.next_page_token !== undefined ? { next_page_token: raw.next_page_token } : {}),
  };
}

const OSV_ORIGIN = "https://api.osv.dev";
const QUERY_BATCH_SIZE = 1000;
const VULN_FETCH_CONCURRENCY = 8;
const MAX_OSV_PAGES = 20;

interface ParsedOsvEvent {
  readonly kind: "introduced" | "fixed" | "last_affected";
  readonly at: string;
}

function parseOsvBound(value: string): string {
  if (value === "0") return "0.0.0-0";
  const parsed = parseSemver(value) ?? coerceSemver(value);
  if (!parsed) {
    throw new PatchProofError("SCAN_UNAVAILABLE", `OSV range contains unreadable version "${value}"`);
  }
  return parsed.version;
}

function eventOrder(kind: ParsedOsvEvent["kind"]): number {
  return kind === "introduced" ? 0 : 1;
}

/**
 * Determine whether `version` of `pkg` (ecosystem: npm) is affected by OSV vulnerability `vuln`.
 * Evaluates explicit `affected.versions` as well as `SEMVER` / `ECOSYSTEM` range events.
 */
export function isVersionAffected(vuln: OsvVuln, pkg: string, version: string): boolean {
  const withdrawn = (vuln as { withdrawn?: unknown }).withdrawn;
  if (typeof withdrawn === "string" && withdrawn.length > 0) return false;

  const parsedVersion = parseSemver(version);
  if (!parsedVersion) {
    throw new PatchProofError("SCAN_UNAVAILABLE", `cannot evaluate invalid SemVer version "${version}"`);
  }

  for (const affected of vuln.affected) {
    if (affected.package.name !== pkg || affected.package.ecosystem !== "npm") continue;

    if (affected.versions) {
      for (const v of affected.versions) {
        if (v === version) return true;
        const pv = parseSemver(v);
        if (pv && compareSemver(pv, parsedVersion) === 0) return true;
      }
    }

    for (const range of affected.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;

      const events: ParsedOsvEvent[] = [];
      for (const ev of range.events) {
        if (ev.introduced !== undefined) {
          events.push({ kind: "introduced", at: parseOsvBound(ev.introduced) });
        }
        if (ev.fixed !== undefined) {
          events.push({ kind: "fixed", at: parseOsvBound(ev.fixed) });
        }
        if (ev.last_affected !== undefined) {
          events.push({ kind: "last_affected", at: parseOsvBound(ev.last_affected) });
        }
      }

      events.sort((a, b) => {
        const cmp = compareSemver(a.at, b.at);
        return cmp !== 0 ? cmp : eventOrder(a.kind) - eventOrder(b.kind);
      });

      let inside = false;
      for (const ev of events) {
        if (ev.kind === "introduced" && gteSemver(parsedVersion, ev.at)) {
          inside = true;
        } else if (ev.kind === "fixed" && gteSemver(parsedVersion, ev.at)) {
          inside = false;
        } else if (ev.kind === "last_affected" && gtSemver(parsedVersion, ev.at)) {
          inside = false;
        }
      }

      if (inside) return true;
    }
  }

  return false;
}

function parseRawVulnList(rawList: unknown[]): OsvVuln[] {
  const out: OsvVuln[] = [];
  for (const raw of rawList) {
    if (typeof raw === "object" && raw !== null && typeof (raw as { withdrawn?: unknown }).withdrawn === "string") {
      continue;
    }
    const parsed = OsvVulnSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PatchProofError("SCAN_UNAVAILABLE", "unreadable OSV vulnerability record");
    }
    out.push(parsed.data);
  }
  return out;
}

async function fetchJsonSafe(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  throwIfAborted(signal, "osv fetch");
  const target = new URL(url);
  if (target.origin !== OSV_ORIGIN) {
    throw new PatchProofError("SCAN_UNAVAILABLE", `refused OSV request to unexpected host ${target.host}`);
  }
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, deadline]);
  let response: Response;
  try {
    response = await fetchImpl(target.href, {
      ...init,
      redirect: "error",
      signal: combined,
    });
  } catch (err) {
    if (signal.aborted) throw new PatchProofError("CANCELLED", "osv fetch cancelled");
    const msg = err instanceof Error ? err.message : String(err);
    throw new PatchProofError("SCAN_UNAVAILABLE", `OSV network failure: ${msg}`);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new PatchProofError("SCAN_UNAVAILABLE", `OSV API returned HTTP ${response.status}`);
  }

  try {
    return (await response.json()) as unknown;
  } catch {
    throw new PatchProofError("SCAN_UNAVAILABLE", "OSV API returned invalid JSON");
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await fn(item);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function fetchLiveOsvVulns(
  queries: ReadonlyArray<{ name: string; version: string }>,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<OsvVuln[]> {
  if (queries.length === 0) return [];
  const vulnIds = new Set<string>();

  for (let i = 0; i < queries.length; i += QUERY_BATCH_SIZE) {
    throwIfAborted(signal, "osv querybatch");
    const batch = queries.slice(i, i + QUERY_BATCH_SIZE);
    const body = JSON.stringify({
      queries: batch.map((q) => ({ package: { name: q.name, ecosystem: "npm" }, version: q.version })),
    });
    const raw = await fetchJsonSafe(
      `${OSV_ORIGIN}/v1/querybatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      },
      signal,
      timeoutMs,
      fetchImpl,
    );
    const batchData = parseOsvBatchQueryResponse(raw);
    if (!batchData || batchData.results.length !== batch.length) {
      throw new PatchProofError("SCAN_UNAVAILABLE", "invalid OSV querybatch response shape");
    }

    for (let j = 0; j < batchData.results.length; j++) {
      const res = batchData.results[j];
      const query = batch[j];
      if (!res || !query) continue;
      for (const v of res.vulns ?? []) vulnIds.add(v.id);

      let pageToken = res.next_page_token;
      let pages = 1;
      while (pageToken) {
        if (pages >= MAX_OSV_PAGES) {
          throw new PatchProofError("SCAN_UNAVAILABLE", `OSV pagination exceeded ${MAX_OSV_PAGES} pages`);
        }
        pages += 1;
        const pageRaw = await fetchJsonSafe(
          `${OSV_ORIGIN}/v1/query`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              package: { name: query.name, ecosystem: "npm" },
              version: query.version,
              page_token: pageToken,
            }),
          },
          signal,
          timeoutMs,
          fetchImpl,
        );
        const pageData = parseOsvSingleQueryResponse(pageRaw);
        if (!pageData) {
          throw new PatchProofError("SCAN_UNAVAILABLE", "invalid OSV paginated query response");
        }
        for (const v of pageData.vulns ?? []) vulnIds.add(v.id);
        pageToken = pageData.next_page_token;
      }
    }
  }

  const sortedIds = [...vulnIds].sort();
  const rawVulns = await mapWithConcurrency(sortedIds, VULN_FETCH_CONCURRENCY, async (id) => {
    return fetchJsonSafe(
      `${OSV_ORIGIN}/v1/vulns/${encodeURIComponent(id)}`,
      { method: "GET" },
      signal,
      timeoutMs,
      fetchImpl,
    );
  });

  return parseRawVulnList(rawVulns);
}

function buildCanonicalAliasMap(
  vulns: readonly OsvVuln[],
  alert: NormalizedAlert,
  findings: readonly ScanFinding[],
): (id: string) => string {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let cur = x;
    while (parent.has(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur) ?? cur;
    }
    const root = cur;
    cur = x;
    while (parent.has(cur) && parent.get(cur) !== root) {
      const next = parent.get(cur) ?? root;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra];
      parent.set(drop, keep);
    }
  };
  const addGroup = (ids: readonly string[]): void => {
    const first = ids[0];
    if (!first) return;
    if (!parent.has(first)) parent.set(first, first);
    for (let i = 1; i < ids.length; i++) {
      const id = ids[i];
      if (!id) continue;
      if (!parent.has(id)) parent.set(id, id);
      union(first, id);
    }
  };

  addGroup([alert.advisoryId, ...alert.aliases]);
  for (const v of vulns) addGroup([v.id, ...v.aliases]);
  for (const f of findings) addGroup([f.advisoryId, ...f.aliases]);
  return find;
}

function scanLockfileWithVulns(lock: ParsedLockfile, vulns: readonly OsvVuln[]): ScanFinding[] {
  const findings: ScanFinding[] = [];
  for (const inst of lock.instances) {
    if (!inst.version || !parseSemver(inst.version)) continue;
    for (const vuln of vulns) {
      if (isVersionAffected(vuln, inst.name, inst.version)) {
        findings.push({
          advisoryId: vuln.id,
          aliases: [...vuln.aliases],
          packageName: inst.name,
          version: inst.version,
          lockfilePath: inst.lockfilePath,
        });
      }
    }
  }
  return findings;
}

function isInstanceAffectedByTrigger(
  version: string,
  targetPackage: string,
  alert: NormalizedAlert,
  triggerVulns: readonly OsvVuln[],
  mode: OsvScanMode,
): boolean {
  const affectedByOsv = triggerVulns.some((v) => isVersionAffected(v, targetPackage, version));
  const hasValidAlertRange = isValidRange(alert.vulnerableRange);
  const affectedByAlertRange =
    hasValidAlertRange && satisfiesRange(version, alert.vulnerableRange, { includePrerelease: true });

  if (triggerVulns.length > 0) {
    return affectedByOsv || affectedByAlertRange;
  }
  if (mode === "fixture_synthetic" || alert.synthetic) {
    if (!hasValidAlertRange) {
      throw new PatchProofError("SCAN_UNAVAILABLE", "synthetic alert has unreadable vulnerableRange");
    }
    return affectedByAlertRange;
  }
  // Live/recorded mode without OSV record of triggering advisory: fall back conservatively to alert range.
  if (!hasValidAlertRange) {
    throw new PatchProofError("SCAN_UNAVAILABLE", "triggering advisory missing from OSV and alert range unreadable");
  }
  return affectedByAlertRange;
}

function unavailableResult(
  mode: OsvScanMode,
  nowIso: string,
  reason: string,
  hasCandidate: boolean,
): SameSessionOsvScanResult {
  const sha = sha256Hex(`scan-unavailable:${reason}`);
  const gate = (name: "TARGET_PRESENT" | "TARGET_REMOVED" | "NO_NEW_KNOWN_VULNERABILITIES"): GateResult => ({
    name,
    status: "UNKNOWN",
    durationMs: 0,
    reasonCode: "SCAN_UNAVAILABLE",
    summary: `vulnerability scan unavailable: ${reason}`.slice(0, 500),
    evidence: { mode, reason },
  });
  return {
    available: false,
    advisoryDataSource: mode,
    osvFetchedAt: nowIso,
    osvResponseSha256: sha,
    vulns: [],
    baselineFindings: [],
    candidateFindings: [],
    targetPresentGate: gate("TARGET_PRESENT"),
    ...(hasCandidate
      ? {
          targetRemovedGate: gate("TARGET_REMOVED"),
          noNewVulnerabilitiesGate: gate("NO_NEW_KNOWN_VULNERABILITIES"),
        }
      : {}),
    errorReason: reason,
  };
}

function parseLockfileOrNull(input: ParsedLockfile | string | unknown): ParsedLockfile | null {
  if (
    typeof input === "object" &&
    input !== null &&
    "instances" in input &&
    "byPath" in input &&
    "raw" in input
  ) {
    return input as ParsedLockfile;
  }
  const parsed = parseLockfile(input);
  return parsed.ok ? parsed.lockfile : null;
}

/**
 * Performs a same-session vulnerability scan across baseline (and optional candidate) lockfiles.
 * Supports `osv_live`, `osv_recorded`, and `fixture_synthetic`, failing closed as SCAN_UNAVAILABLE (UNKNOWN).
 */
export async function sameSessionOsvScan(
  input: SameSessionOsvScanInput,
): Promise<SameSessionOsvScanResult> {
  const start = Date.now();
  throwIfAborted(input.signal, "same-session OSV scan");

  const now = input.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const hasCandidate = input.candidateLockfile !== undefined;

  const baseLock = parseLockfileOrNull(input.baselineLockfile);
  if (!baseLock) {
    return unavailableResult(input.mode, nowIso, "baseline lockfile could not be parsed", hasCandidate);
  }
  const candLock = hasCandidate ? parseLockfileOrNull(input.candidateLockfile) : null;
  if (hasCandidate && !candLock) {
    return unavailableResult(input.mode, nowIso, "candidate lockfile could not be parsed", hasCandidate);
  }

  let vulns: OsvVuln[];
  let osvFetchedAt = nowIso;
  let osvResponseSha256: string;

  try {
    if (input.mode === "osv_live") {
      const pairMap = new Map<string, { name: string; version: string }>();
      for (const inst of [...baseLock.instances, ...(candLock?.instances ?? [])]) {
        if (!inst.version || !parseSemver(inst.version)) continue;
        pairMap.set(`${inst.name}@${inst.version}`, { name: inst.name, version: inst.version });
      }
      const fetchImpl = input.fetchImpl ?? fetch;
      vulns = await fetchLiveOsvVulns(
        [...pairMap.values()],
        input.signal,
        fetchImpl,
        input.timeoutMs ?? 30_000,
      );
      osvFetchedAt = now().toISOString();
      osvResponseSha256 = sha256Hex(canonicalJson(vulns));
    } else {
      const rawCassette = input.cassettes;
      if (!rawCassette) {
        return unavailableResult(input.mode, nowIso, "missing OSV cassette data", hasCandidate);
      }
      if (Array.isArray(rawCassette)) {
        vulns = parseRawVulnList(rawCassette);
        osvResponseSha256 = sha256Hex(canonicalJson(vulns));
      } else {
        const cassette = rawCassette as OsvCassette;
        if (cassette.status !== undefined && cassette.status >= 400) {
          return unavailableResult(input.mode, nowIso, `cassette HTTP ${cassette.status}`, hasCandidate);
        }
        if (cassette.error) {
          return unavailableResult(input.mode, nowIso, cassette.error, hasCandidate);
        }
        if (!Array.isArray(cassette.vulns)) {
          return unavailableResult(input.mode, nowIso, "cassette vulns array missing", hasCandidate);
        }
        vulns = parseRawVulnList(cassette.vulns);
        if (cassette.recordedAt) osvFetchedAt = cassette.recordedAt;
        osvResponseSha256 = cassette.osvResponseSha256 ?? cassette.sha256 ?? sha256Hex(canonicalJson(vulns));
      }
    }

    throwIfAborted(input.signal, "same-session OSV scan evaluation");

    const triggerIds = new Set([input.alert.advisoryId, ...input.alert.aliases]);
    const triggerVulns = vulns.filter((v) => [v.id, ...v.aliases].some((id) => triggerIds.has(id)));

    const baselineFindings = scanLockfileWithVulns(baseLock, vulns);
    const candidateFindings = candLock ? scanLockfileWithVulns(candLock, vulns) : [];

    // Evaluate TARGET_PRESENT across all baseline instances of targetPackage.
    const baseTargetInstances = findPackageInstances(baseLock, input.targetPackage);
    const vulnerableBaseInstances = baseTargetInstances.filter((inst) => {
      if (!inst.version || !parseSemver(inst.version)) return false;
      return isInstanceAffectedByTrigger(inst.version, input.targetPackage, input.alert, triggerVulns, input.mode);
    });

    // If synthetic mode matched via alert.vulnerableRange without an OSV entry, record finding for traceability.
    for (const inst of vulnerableBaseInstances) {
      const alreadyRecorded = baselineFindings.some(
        (f) =>
          f.lockfilePath === inst.lockfilePath &&
          [f.advisoryId, ...f.aliases].some((id) => triggerIds.has(id)),
      );
      if (!alreadyRecorded) {
        baselineFindings.push({
          advisoryId: input.alert.advisoryId,
          aliases: [...input.alert.aliases],
          packageName: inst.name,
          version: inst.version,
          lockfilePath: inst.lockfilePath,
        });
      }
    }

    const durationMs = Math.max(0, Date.now() - start);
    const targetPresentGate: GateResult =
      vulnerableBaseInstances.length > 0
        ? {
            name: "TARGET_PRESENT",
            status: "PASS",
            durationMs,
            summary: `target ${input.targetPackage} vulnerable in baseline (${vulnerableBaseInstances.length} instance(s))`,
            evidence: {
              advisoryDataSource: input.mode,
              vulnerableInstances: vulnerableBaseInstances.map((i) => ({
                lockfilePath: i.lockfilePath,
                version: i.version,
              })),
            },
          }
        : {
            name: "TARGET_PRESENT",
            status: "FAIL",
            durationMs,
            reasonCode: "TARGET_NOT_PRESENT",
            summary: `no baseline instance of ${input.targetPackage} is inside the affected range`,
            evidence: {
              advisoryDataSource: input.mode,
              checkedInstances: baseTargetInstances.map((i) => ({
                lockfilePath: i.lockfilePath,
                version: i.version,
              })),
            },
          };

    if (!candLock) {
      return {
        available: true,
        advisoryDataSource: input.mode,
        osvFetchedAt,
        osvResponseSha256,
        vulns,
        baselineFindings,
        candidateFindings: [],
        targetPresentGate,
      };
    }

    // Evaluate TARGET_REMOVED across all depths of candidate lockfile.
    const candTargetInstances = findPackageInstances(candLock, input.targetPackage);
    const remainingVulnerable = candTargetInstances.filter((inst) => {
      if (!inst.version || !parseSemver(inst.version)) {
        throw new PatchProofError("SCAN_UNAVAILABLE", "candidate target instance has invalid version");
      }
      return isInstanceAffectedByTrigger(inst.version, input.targetPackage, input.alert, triggerVulns, input.mode);
    });

    for (const inst of remainingVulnerable) {
      const alreadyRecorded = candidateFindings.some(
        (f) =>
          f.lockfilePath === inst.lockfilePath &&
          [f.advisoryId, ...f.aliases].some((id) => triggerIds.has(id)),
      );
      if (!alreadyRecorded) {
        candidateFindings.push({
          advisoryId: input.alert.advisoryId,
          aliases: [...input.alert.aliases],
          packageName: inst.name,
          version: inst.version,
          lockfilePath: inst.lockfilePath,
        });
      }
    }

    const targetRemovedGate: GateResult =
      remainingVulnerable.length === 0
        ? {
            name: "TARGET_REMOVED",
            status: "PASS",
            durationMs,
            summary: `no vulnerable instance of ${input.targetPackage} remains across ${candTargetInstances.length} lockfile instance(s)`,
            evidence: {
              advisoryDataSource: input.mode,
              checkedInstances: candTargetInstances.map((i) => ({
                lockfilePath: i.lockfilePath,
                version: i.version,
              })),
            },
          }
        : {
            name: "TARGET_REMOVED",
            status: "FAIL",
            durationMs,
            reasonCode: "TRANSITIVE_REMAINS",
            summary: `${remainingVulnerable.length} vulnerable instance(s) of ${input.targetPackage} remain in candidate lockfile`,
            evidence: {
              advisoryDataSource: input.mode,
              remainingInstances: remainingVulnerable.map((i) => ({
                lockfilePath: i.lockfilePath,
                version: i.version,
              })),
            },
          };

    // Evaluate NO_NEW_KNOWN_VULNERABILITIES (normalized by id+aliases; baseline minus target).
    const canonical = buildCanonicalAliasMap(vulns, input.alert, [...baselineFindings, ...candidateFindings]);
    const targetAdvisoryCanon = canonical(input.alert.advisoryId);

    const baselineAllowedByPkg = new Map<string, Set<string>>();
    for (const bf of baselineFindings) {
      if (bf.packageName === input.targetPackage) continue;
      const canon = canonical(bf.advisoryId);
      if (canon === targetAdvisoryCanon) continue;
      let set = baselineAllowedByPkg.get(bf.packageName);
      if (!set) {
        set = new Set<string>();
        baselineAllowedByPkg.set(bf.packageName, set);
      }
      set.add(canon);
    }

    const newFindings: ScanFinding[] = [];
    for (const cf of candidateFindings) {
      const canon = canonical(cf.advisoryId);
      if (cf.packageName === input.targetPackage || canon === targetAdvisoryCanon) {
        newFindings.push(cf);
        continue;
      }
      if (!baselineAllowedByPkg.get(cf.packageName)?.has(canon)) {
        newFindings.push(cf);
      }
    }

    const noNewVulnerabilitiesGate: GateResult =
      newFindings.length === 0
        ? {
            name: "NO_NEW_KNOWN_VULNERABILITIES",
            status: "PASS",
            durationMs,
            summary: `same-session OSV scan introduced no new known vulnerabilities`,
            evidence: {
              advisoryDataSource: input.mode,
              baselineFindingCount: baselineFindings.length,
              candidateFindingCount: candidateFindings.length,
            },
          }
        : {
            name: "NO_NEW_KNOWN_VULNERABILITIES",
            status: "FAIL",
            durationMs,
            reasonCode: "NEW_VULNERABILITY",
            summary: `candidate introduced or retains ${newFindings.length} disallowed vulnerability finding(s)`,
            evidence: {
              advisoryDataSource: input.mode,
              newFindings: newFindings.slice(0, 20),
            },
          };

    return {
      available: true,
      advisoryDataSource: input.mode,
      osvFetchedAt,
      osvResponseSha256,
      vulns,
      baselineFindings,
      candidateFindings,
      targetPresentGate,
      targetRemovedGate,
      noNewVulnerabilitiesGate,
    };
  } catch (err) {
    if (err instanceof PatchProofError && err.code === "CANCELLED") throw err;
    if (input.signal.aborted) throw new PatchProofError("CANCELLED", "osv scan cancelled");
    const reason = err instanceof Error ? err.message : String(err);
    return unavailableResult(input.mode, nowIso, reason, hasCandidate);
  }
}
