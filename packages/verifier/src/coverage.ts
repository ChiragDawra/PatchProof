import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GateResult } from "@patchproof/contracts";

interface V8CoverageRange {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

interface V8CoverageFunction {
  readonly functionName?: string;
  readonly ranges: readonly V8CoverageRange[];
}

interface V8CoverageScript {
  readonly url: string;
  readonly functions: readonly V8CoverageFunction[];
}

interface V8CoverageFile {
  readonly result: readonly V8CoverageScript[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseV8CoverageFile(raw: unknown): V8CoverageFile | null {
  if (!isRecord(raw) || !Array.isArray(raw.result)) return null;
  const result: V8CoverageScript[] = [];
  for (const script of raw.result) {
    if (!isRecord(script) || typeof script.url !== "string" || !Array.isArray(script.functions)) {
      return null;
    }
    const functions: V8CoverageFunction[] = [];
    for (const fn of script.functions) {
      if (!isRecord(fn) || !Array.isArray(fn.ranges)) return null;
      if (fn.functionName !== undefined && typeof fn.functionName !== "string") return null;
      const ranges: V8CoverageRange[] = [];
      for (const range of fn.ranges) {
        if (
          !isRecord(range) ||
          typeof range.startOffset !== "number" ||
          typeof range.endOffset !== "number" ||
          typeof range.count !== "number"
        ) {
          return null;
        }
        ranges.push({
          startOffset: range.startOffset,
          endOffset: range.endOffset,
          count: range.count,
        });
      }
      functions.push({
        ...(fn.functionName !== undefined ? { functionName: fn.functionName } : {}),
        ranges,
      });
    }
    result.push({ url: script.url, functions });
  }
  return { result };
}

function normalizeCoverageUrl(rawUrl: string): string {
  let cleaned = rawUrl.trim();
  if (cleaned.startsWith("file://")) {
    cleaned = cleaned.slice("file://".length);
  }
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw if percent-encoding is malformed.
  }
  if (/^\/[A-Za-z]:\//.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  return cleaned.replace(/\\/g, "/");
}

function isTargetPackageScript(url: string, targetPackage: string): boolean {
  const norm = normalizeCoverageUrl(url);
  const marker = "/node_modules/";
  const lastIdx = norm.lastIndexOf(marker);
  if (lastIdx !== -1) {
    const rest = norm.slice(lastIdx + marker.length);
    return rest.startsWith(`${targetPackage}/`);
  }
  if (norm.startsWith("node_modules/")) {
    const rest = norm.slice("node_modules/".length);
    return rest.startsWith(`${targetPackage}/`);
  }
  return false;
}

function readCoverageBuffersFromDir(dirPath: string): { buffers: Buffer[]; error?: string } {
  if (!existsSync(dirPath)) return { buffers: [] };
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { buffers: [], error: "coverage path is not a regular directory" };
  }
  const entries = readdirSync(dirPath).filter((name) => name.endsWith(".json")).sort();
  const buffers: Buffer[] = [];
  for (const entry of entries) {
    const full = join(dirPath, entry);
    const entryStat = lstatSync(full);
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      return { buffers: [], error: `refused non-regular coverage file ${entry}` };
    }
    buffers.push(readFileSync(full));
  }
  return { buffers };
}

/**
 * Evaluate TARGET_EXERCISED (advisory) from NODE_V8_COVERAGE directory or JSON buffers.
 * Returns NOT_APPLICABLE when no coverage data was collected, PASS when at least one file
 * under `node_modules/<targetPackage>/` has executed ranges (`count > 0`), FAIL when coverage
 * exists without executing the target, and UNKNOWN if coverage data is malformed.
 */
export function evaluateTargetExercised(
  covDirOrBuffers: string | ReadonlyArray<Uint8Array | Buffer | string> | null | undefined,
  targetPackage: string,
): GateResult {
  const start = Date.now();
  if (covDirOrBuffers === null || covDirOrBuffers === undefined) {
    return {
      name: "TARGET_EXERCISED",
      status: "NOT_APPLICABLE",
      durationMs: Math.max(0, Date.now() - start),
      summary: "no V8 coverage data collected",
      evidence: { reason: "no_coverage_input" },
    };
  }

  let payloads: Array<string | Uint8Array>;
  if (typeof covDirOrBuffers === "string") {
    const read = readCoverageBuffersFromDir(covDirOrBuffers);
    if (read.error) {
      return {
        name: "TARGET_EXERCISED",
        status: "UNKNOWN",
        durationMs: Math.max(0, Date.now() - start),
        summary: read.error,
        evidence: { error: read.error },
      };
    }
    payloads = read.buffers;
  } else {
    payloads = [...covDirOrBuffers];
  }

  if (payloads.length === 0) {
    return {
      name: "TARGET_EXERCISED",
      status: "NOT_APPLICABLE",
      durationMs: Math.max(0, Date.now() - start),
      summary: "no V8 coverage files present",
      evidence: { fileCount: 0 },
    };
  }

  const executedFiles = new Set<string>();
  let matchedScripts = 0;
  let totalScripts = 0;
  let totalExecutedRanges = 0;

  for (const payload of payloads) {
    const rawText = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
    let json: unknown;
    try {
      json = JSON.parse(rawText) as unknown;
    } catch {
      return {
        name: "TARGET_EXERCISED",
        status: "UNKNOWN",
        durationMs: Math.max(0, Date.now() - start),
        summary: "malformed V8 coverage JSON",
        evidence: { error: "invalid_json" },
      };
    }

    const parsedData = parseV8CoverageFile(json);
    if (!parsedData) {
      return {
        name: "TARGET_EXERCISED",
        status: "UNKNOWN",
        durationMs: Math.max(0, Date.now() - start),
        summary: "unexpected V8 coverage JSON schema",
        evidence: { error: "schema_mismatch" },
      };
    }

    for (const script of parsedData.result) {
      totalScripts += 1;
      if (!isTargetPackageScript(script.url, targetPackage)) continue;
      matchedScripts += 1;
      let executedInScript = 0;
      for (const fn of script.functions) {
        for (const range of fn.ranges) {
          if (range.count > 0 && range.endOffset > range.startOffset) {
            executedInScript += 1;
          }
        }
      }
      if (executedInScript > 0) {
        totalExecutedRanges += executedInScript;
        executedFiles.add(normalizeCoverageUrl(script.url));
      }
    }
  }

  const files = [...executedFiles].sort();
  if (files.length > 0) {
    return {
      name: "TARGET_EXERCISED",
      status: "PASS",
      durationMs: Math.max(0, Date.now() - start),
      summary: `target "${targetPackage}" exercised across ${files.length} file(s)`,
      evidence: {
        executedFiles: files.slice(0, 50),
        matchedScripts,
        totalExecutedRanges,
      },
    };
  }

  return {
    name: "TARGET_EXERCISED",
    status: "FAIL",
    durationMs: Math.max(0, Date.now() - start),
    summary: `target "${targetPackage}" was not executed during tests (advisory warning)`,
    evidence: {
      executedFiles: [],
      matchedScripts,
      totalScripts,
    },
  };
}
