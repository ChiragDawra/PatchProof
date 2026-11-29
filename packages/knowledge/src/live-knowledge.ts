import { createGunzip } from "node:zlib";
import { Readable } from "node:stream";
import {
  AdvisoryLookupSchema,
  canonicalJson,
  OsvVulnSchema,
  PackumentSchema,
  PatchProofError,
  throwIfAborted,
  TriageDecisionSchema,
} from "@patchproof/contracts";
import type {
  AdvisoryLookup,
  ContentStore,
  KnowledgeAdapter,
  NormalizedAlert,
  OsvVuln,
  PackageDoc,
  Packument,
  TriageDecision,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";

const OSV_QUERY_URL = "https://api.osv.dev/v1/query";
const DEFAULT_REGISTRY_BASE = "https://registry.npmjs.org";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 10 * 1024 * 1024;
const MAX_TARBALL_BYTES = 25 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_DOC_FILE_BYTES = 512 * 1024;

export interface LiveKnowledgeAdapterOptions {
  contentStore: ContentStore;
  fetch?: typeof globalThis.fetch;
  registryBaseUrl?: string;
  osvQueryUrl?: string;
  timeoutMs?: number;
}

interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

const DOC_PATH_PATTERN =
  /^(?:readme(?:\.[a-z0-9]+)?|changelog(?:\.[a-z0-9]+)?|history(?:\.[a-z0-9]+)?|changes(?:\.[a-z0-9]+)?|release[_-]?notes(?:\.[a-z0-9]+)?|migration(?:\.[a-z0-9]+)?|upgrading(?:\.[a-z0-9]+)?|docs\/[^/]+\.(?:md|mdx|txt|rst)|types\/[^/]+\.d\.ts|[^/]+\.d\.ts)$/i;

function parseSemVer(input: string): SemVer | null {
  const cleaned = input.trim().replace(/^v/i, "");
  const match =
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      cleaned,
    );
  if (!match) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
    raw: cleaned,
  };
}

function compareIdentifiers(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const idA = a.prerelease[i];
    const idB = b.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    const cmp = compareIdentifiers(idA, idB);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

function satisfiesSingleComparator(version: SemVer, comparator: string): boolean {
  const trimmed = comparator.trim();
  if (!trimmed || trimmed === "*") return true;

  const caret = /^\^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(
    trimmed,
  );
  if (caret) {
    const major = Number(caret[1]);
    const minor = Number(caret[2] ?? 0);
    const patch = Number(caret[3] ?? 0);
    const lower = parseSemVer(
      `${major}.${minor}.${patch}${caret[4] ? `-${caret[4]}` : ""}`,
    );
    if (!lower || compareSemVer(version, lower) < 0) return false;
    if (major > 0) return version.major === major;
    if (minor > 0) return version.major === 0 && version.minor === minor;
    return (
      version.major === 0 && version.minor === 0 && version.patch === patch
    );
  }

  const tilde = /^~(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(
    trimmed,
  );
  if (tilde) {
    const major = Number(tilde[1]);
    const minor = Number(tilde[2] ?? 0);
    const patch = Number(tilde[3] ?? 0);
    const lower = parseSemVer(
      `${major}.${minor}.${patch}${tilde[4] ? `-${tilde[4]}` : ""}`,
    );
    if (!lower || compareSemVer(version, lower) < 0) return false;
    return version.major === major && version.minor === minor;
  }

  const opMatch = /^(>=|<=|>|<|=)?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(
    trimmed,
  );
  if (!opMatch) return true;

  const op = opMatch[1] ?? "=";
  const target = parseSemVer(opMatch[2]!);
  if (!target) return true;

  const cmp = compareSemVer(version, target);
  if (op === "=") return cmp === 0;
  if (op === ">") return cmp > 0;
  if (op === ">=") return cmp >= 0;
  if (op === "<") return cmp < 0;
  if (op === "<=") return cmp <= 0;
  return false;
}

function satisfiesRange(version: SemVer, rangeExpr: string): boolean {
  const branches = rangeExpr
    .split("||")
    .map((b) => b.trim())
    .filter(Boolean);
  if (branches.length === 0) return true;

  return branches.some((branch) => {
    const parts = branch
      .split(/[\s,]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    return parts.every((part) => satisfiesSingleComparator(version, part));
  });
}

function isAffectedByVuln(
  pkg: string,
  version: SemVer,
  vuln: OsvVuln,
): boolean {
  for (const affected of vuln.affected) {
    if (
      affected.package.ecosystem.toLowerCase() !== "npm" ||
      affected.package.name !== pkg
    ) {
      continue;
    }

    if (affected.versions?.includes(version.raw)) {
      return true;
    }

    for (const range of affected.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;

      let introduced: SemVer | null = null;
      let fixed: SemVer | null = null;
      let lastAffected: SemVer | null = null;

      for (const event of range.events) {
        if (typeof event.introduced === "string") {
          introduced =
            event.introduced === "0"
              ? { major: 0, minor: 0, patch: 0, prerelease: [], raw: "0.0.0" }
              : parseSemVer(event.introduced);
        }
        if (typeof event.fixed === "string") {
          fixed = parseSemVer(event.fixed);
        }
        if (typeof event.last_affected === "string") {
          lastAffected = parseSemVer(event.last_affected);
        }
      }

      if (introduced && compareSemVer(version, introduced) >= 0) {
        if (fixed && compareSemVer(version, fixed) < 0) return true;
        if (lastAffected && compareSemVer(version, lastAffected) <= 0) {
          return true;
        }
        if (!fixed && !lastAffected) return true;
      }
    }
  }

  return false;
}

function isAllowedByHost(urlString: string, allowedHosts: ReadonlySet<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && allowedHosts.has(parsed.hostname);
}

async function gunzipBounded(
  compressed: Uint8Array,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;

    gunzip.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        gunzip.destroy(
          new PatchProofError(
            "INVALID_INPUT",
            "Uncompressed package archive exceeds safety limit",
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on("end", () => resolve(Buffer.concat(chunks)));
    gunzip.on("error", (err) => reject(err));

    Readable.from(Buffer.from(compressed)).pipe(gunzip);
  });
}

function extractTarTextEntries(
  tarBuffer: Buffer,
): Array<{ relativePath: string; content: string }> {
  const results: Array<{ relativePath: string; content: string }> = [];
  let offset = 0;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    const rawName = header
      .subarray(0, 100)
      .toString("utf8")
      .replace(/\0.*$/, "");
    const rawPrefix = header
      .subarray(345, 500)
      .toString("utf8")
      .replace(/\0.*$/, "");
    const sizeOctal = header
      .subarray(124, 136)
      .toString("utf8")
      .replace(/\0.*$/, "")
      .trim();
    const typeFlag = header.subarray(156, 157).toString("utf8");

    const fileSize = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
      throw new PatchProofError("INTERNAL_ERROR", "Corrupt tar entry size");
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + fileSize;
    const paddedSize = Math.ceil(fileSize / 512) * 512;
    offset = dataStart + paddedSize;

    if (dataEnd > tarBuffer.length) break;

    const isRegularFile = typeFlag === "0" || typeFlag === "\0" || typeFlag === "";
    if (!isRegularFile || fileSize === 0 || fileSize > MAX_DOC_FILE_BYTES) {
      continue;
    }

    const fullPath = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const normalized = fullPath.replace(/^package\//, "");

    if (
      !normalized ||
      normalized.includes("..") ||
      normalized.startsWith("/") ||
      !DOC_PATH_PATTERN.test(normalized)
    ) {
      continue;
    }

    const slice = tarBuffer.subarray(dataStart, dataEnd);
    if (slice.includes(0)) continue;

    results.push({
      relativePath: normalized,
      content: slice.toString("utf8"),
    });
  }

  return results;
}

export class LiveKnowledgeAdapter implements KnowledgeAdapter {
  readonly source = "live" as const;

  private readonly contentStore: ContentStore;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly registryBaseUrl: string;
  private readonly osvQueryUrl: string;
  private readonly timeoutMs: number;
  private readonly allowedHosts: Set<string>;

  constructor(options: LiveKnowledgeAdapterOptions) {
    if (!options?.contentStore) {
      throw new PatchProofError(
        "CONFIG_INVALID",
        "ContentStore is required for LiveKnowledgeAdapter",
      );
    }

    this.contentStore = options.contentStore;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.registryBaseUrl = (
      options.registryBaseUrl ?? DEFAULT_REGISTRY_BASE
    ).replace(/\/+$/, "");
    this.osvQueryUrl = options.osvQueryUrl ?? OSV_QUERY_URL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const registryHost = new URL(this.registryBaseUrl).hostname;
    const osvHost = new URL(this.osvQueryUrl).hostname;
    this.allowedHosts = new Set([registryHost, osvHost, "registry.npmjs.org"]);
  }

  async advisoriesFor(pkg: string, signal: AbortSignal): Promise<AdvisoryLookup> {
    throwIfAborted(signal, "OSV advisory lookup");

    const response = await this.fetchWithTimeout(
      this.osvQueryUrl,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          package: {
            name: pkg,
            ecosystem: "npm",
          },
        }),
      },
      signal,
    );

    if (!response.ok) {
      throw new PatchProofError(
        response.status === 429 ? "RATE_LIMITED" : "INTERNAL_ERROR",
        `OSV advisory query failed with HTTP ${response.status}`,
      );
    }

    const rawText = await response.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_JSON_BYTES) {
      throw new PatchProofError("INVALID_INPUT", "OSV response exceeded size limit");
    }

    let parsedBody: { vulns?: unknown[] };
    try {
      parsedBody = JSON.parse(rawText) as { vulns?: unknown[] };
    } catch {
      throw new PatchProofError("INTERNAL_ERROR", "OSV returned invalid JSON");
    }

    const rawVulns = Array.isArray(parsedBody.vulns) ? parsedBody.vulns : [];
    const vulns: OsvVuln[] = [];

    for (const item of rawVulns) {
      const checked = OsvVulnSchema.safeParse(item);
      if (checked.success) {
        vulns.push(checked.data);
      }
    }

    const fetchedAt = new Date().toISOString();
    const sha256 = sha256Hex(canonicalJson(vulns));

    return AdvisoryLookupSchema.parse({
      vulns,
      fetchedAt,
      sha256,
    });
  }

  async packument(pkg: string, signal: AbortSignal): Promise<Packument> {
    throwIfAborted(signal, "npm packument lookup");

    const encodedPkg = encodeURIComponent(pkg).replace(/%40/g, "@");
    const url = `${this.registryBaseUrl}/${encodedPkg}`;

    const response = await this.fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: {
          accept: "application/vnd.npm.install-v1+json, application/json",
        },
      },
      signal,
    );

    if (response.status === 404) {
      throw new PatchProofError("NOT_FOUND", `npm package not found: ${pkg}`);
    }

    if (!response.ok) {
      throw new PatchProofError(
        response.status === 429 ? "RATE_LIMITED" : "INTERNAL_ERROR",
        `npm registry failed with HTTP ${response.status}`,
      );
    }

    const rawText = await response.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_JSON_BYTES) {
      throw new PatchProofError(
        "INVALID_INPUT",
        "npm packument exceeded size limit",
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch {
      throw new PatchProofError("INTERNAL_ERROR", "npm registry returned invalid JSON");
    }

    const parsed = PackumentSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new PatchProofError(
        "INTERNAL_ERROR",
        `Invalid npm packument shape for ${pkg}`,
      );
    }

    return parsed.data;
  }

  async selectVersion(
    alert: NormalizedAlert,
    resolvedVersion: string,
    declaredSpec: string,
    opts: { allowMajor: boolean },
    signal: AbortSignal,
  ): Promise<TriageDecision> {
    throwIfAborted(signal, "deterministic version selection");

    const currentSemver = parseSemVer(resolvedVersion);
    if (!currentSemver) {
      return TriageDecisionSchema.parse({
        eligible: false,
        score: 0,
        reasonCode: "INVALID_INPUT",
        rejectedVersions: [],
        dataConflicts: [`Unparseable resolved version: ${resolvedVersion}`],
      });
    }

    const [packumentData, advisoryData] = await Promise.all([
      this.packument(alert.packageName, signal),
      this.advisoriesFor(alert.packageName, signal),
    ]);

    const rejectedVersions: Array<{ version: string; reason: string }> = [];
    const dataConflicts: string[] = [];

    const matchingAdvisory = advisoryData.vulns.find(
      (v) =>
        v.id === alert.advisoryId ||
        v.aliases.includes(alert.advisoryId) ||
        alert.aliases.some((a) => v.id === a || v.aliases.includes(a)),
    );

    if (!matchingAdvisory) {
      dataConflicts.push(
        `Advisory ${alert.advisoryId} not found in live OSV records for ${alert.packageName}`,
      );
    }

    if (
      alert.firstPatchedVersion &&
      !packumentData.versions[alert.firstPatchedVersion]
    ) {
      dataConflicts.push(
        `Alert firstPatchedVersion ${alert.firstPatchedVersion} is absent from npm packument`,
      );
    }

    const allVersions = Object.keys(packumentData.versions)
      .map((v) => parseSemVer(v))
      .filter((v): v is SemVer => v !== null)
      .sort(compareSemVer);

    const eligibleCandidates: SemVer[] = [];

    for (const candidate of allVersions) {
      const meta = packumentData.versions[candidate.raw];
      if (!meta) continue;

      if (compareSemVer(candidate, currentSemver) <= 0) {
        rejectedVersions.push({
          version: candidate.raw,
          reason: "not_newer_than_resolved",
        });
        continue;
      }

      if (candidate.prerelease.length > 0 && currentSemver.prerelease.length === 0) {
        rejectedVersions.push({
          version: candidate.raw,
          reason: "prerelease_excluded",
        });
        continue;
      }

      if (meta.deprecated) {
        rejectedVersions.push({
          version: candidate.raw,
          reason: "deprecated",
        });
        continue;
      }

      if (!opts.allowMajor && candidate.major > currentSemver.major) {
        rejectedVersions.push({
          version: candidate.raw,
          reason: "major_upgrade_disallowed",
        });
        continue;
      }

      if (satisfiesRange(candidate, alert.vulnerableRange)) {
        rejectedVersions.push({
          version: candidate.raw,
          reason: "still_within_alert_vulnerable_range",
        });
        continue;
      }

      const activeVuln = advisoryData.vulns.find((v) =>
        isAffectedByVuln(alert.packageName, candidate, v),
      );
      if (activeVuln) {
        rejectedVersions.push({
          version: candidate.raw,
          reason: `affected_by_${activeVuln.id}`,
        });
        continue;
      }

      eligibleCandidates.push(candidate);
    }

    if (eligibleCandidates.length === 0) {
      return TriageDecisionSchema.parse({
        eligible: false,
        score: 0,
        reasonCode: "NO_SAFE_VERSION",
        rejectedVersions,
        dataConflicts,
      });
    }

    const inRangeCandidates = eligibleCandidates.filter((c) =>
      satisfiesRange(c, declaredSpec),
    );
    const chosen = (inRangeCandidates[0] ?? eligibleCandidates[0])!;
    const majorUpgrade = chosen.major > currentSemver.major;

    let score = 100;
    if (majorUpgrade) score -= 25;
    if (inRangeCandidates.length === 0) score -= 10;
    if (dataConflicts.length > 0) score -= 10;

    return TriageDecisionSchema.parse({
      eligible: true,
      score: Math.max(1, score),
      selectedVersion: chosen.raw,
      majorUpgrade,
      rejectedVersions,
      dataConflicts,
    });
  }

  async packageDocs(
    pkg: string,
    version: string,
    signal: AbortSignal,
  ): Promise<PackageDoc[]> {
    throwIfAborted(signal, "package tarball doc extraction");

    const packumentData = await this.packument(pkg, signal);
    const versionEntry = packumentData.versions[version];

    if (!versionEntry) {
      throw new PatchProofError(
        "NOT_FOUND",
        `Version ${version} not found for package ${pkg}`,
      );
    }

    const tarballUrl = versionEntry.dist.tarball;
    if (!isAllowedByHost(tarballUrl, this.allowedHosts)) {
      throw new PatchProofError(
        "INVALID_INPUT",
        `Tarball host is not allowlisted: ${tarballUrl}`,
      );
    }

    const response = await this.fetchWithTimeout(
      tarballUrl,
      { method: "GET" },
      signal,
    );

    if (!response.ok) {
      throw new PatchProofError(
        "INTERNAL_ERROR",
        `Failed to download tarball (${response.status})`,
      );
    }

    const compressedBuffer = await response.arrayBuffer();
    if (compressedBuffer.byteLength > MAX_TARBALL_BYTES) {
      throw new PatchProofError(
        "INVALID_INPUT",
        "Package tarball exceeds maximum size limit",
      );
    }

    const tarBuffer = await gunzipBounded(
      new Uint8Array(compressedBuffer),
      MAX_UNCOMPRESSED_BYTES,
    );
    const extracted = extractTarTextEntries(tarBuffer);

    const docs: PackageDoc[] = [];
    for (const entry of extracted) {
      throwIfAborted(signal, "store extracted package doc");
      const contentRef = await this.contentStore.put(entry.content);
      docs.push({
        path: entry.relativePath,
        sha256: contentRef.sha256,
        content: contentRef,
      });
    }

    return docs.sort((a, b) => a.path.localeCompare(b.path));
  }

  async changelog(
    pkg: string,
    fromVersion: string,
    toVersion: string,
    signal: AbortSignal,
  ): Promise<string> {
    throwIfAborted(signal, "changelog lookup");

    const docs = await this.packageDocs(pkg, toVersion, signal);
    const changelogDoc = docs.find((d) =>
      /^(?:changelog|history|changes|release[_-]?notes)/i.test(d.path),
    );

    if (!changelogDoc) return "";

    const fullText = await this.contentStore.get(changelogDoc.sha256);
    if (!fullText) return "";

    const lines = fullText.split(/\r?\n/);
    const startIdx = lines.findIndex((line) =>
      line.includes(toVersion.replace(/^v/i, "")),
    );
    if (startIdx === -1) {
      return fullText.slice(0, 16_000);
    }

    const cleanFrom = fromVersion.replace(/^v/i, "");
    const collected: string[] = [];
    for (let i = startIdx; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (i > startIdx && /^#{1,3}\s+/.test(line) && line.includes(cleanFrom)) {
        break;
      }
      collected.push(line);
      if (collected.join("\n").length >= 16_000) break;
    }

    return collected.join("\n").trim();
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const combinedSignal = AbortSignal.any([signal, controller.signal]);

    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: combinedSignal,
        redirect: "error",
      });
    } catch (error) {
      if (signal.aborted) {
        throw new PatchProofError("CANCELLED", "Knowledge request cancelled");
      }
      if (controller.signal.aborted) {
        throw new PatchProofError("TIMEOUT", "Knowledge request timed out");
      }
      throw new PatchProofError(
        "INTERNAL_ERROR",
        "Knowledge network request failed",
        { cause: error instanceof Error ? error.name : "unknown" },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}