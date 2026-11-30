import { PatchProofError } from "@patchproof/contracts";

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
  readonly build: readonly string[];
  /** Canonical version string without leading "v" or build metadata: major.minor.patch[-pre]. */
  readonly version: string;
  /** Original normalized version including build metadata if provided. */
  readonly raw: string;
}

const STRICT_SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const COERCE_SEMVER_RE =
  /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const SUPPORTED_SPEC_RE =
  /^(\^|~|=)?v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?)?(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;

function parsePrerelease(raw: string | undefined): readonly (string | number)[] {
  if (!raw) return [];
  return raw.split(".").map((part) => (NUMERIC_ID_RE.test(part) ? Number(part) : part));
}

function buildSemVer(
  major: number,
  minor: number,
  patch: number,
  preRaw?: string,
  buildRaw?: string,
): SemVer {
  const prerelease = parsePrerelease(preRaw);
  const build = buildRaw ? buildRaw.split(".") : [];
  const base = `${major}.${minor}.${patch}`;
  const version = preRaw ? `${base}-${preRaw}` : base;
  const raw = buildRaw ? `${version}+${buildRaw}` : version;
  return { major, minor, patch, prerelease, build, version, raw };
}

/** Parse a strict SemVer 2.0.0 string (optional leading "v"). Returns null if invalid. */
export function parseSemver(input: string): SemVer | null {
  const trimmed = input.trim();
  const match = STRICT_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return buildSemVer(major, minor, patch, match[4], match[5]);
}

/** Coerce partial versions such as "0", "1", "1.2", or "v1.2.3" into SemVer 2.0.0. */
export function coerceSemver(input: string): SemVer | null {
  const trimmed = input.trim();
  const match = COERCE_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return buildSemVer(major, minor, patch, match[4], match[5]);
}

function toSemVer(input: string | SemVer): SemVer {
  if (typeof input !== "string") return input;
  const parsed = parseSemver(input);
  if (!parsed) {
    throw new PatchProofError("INVALID_INPUT", `invalid SemVer 2.0.0 version: ${input}`);
  }
  return parsed;
}

/** Compare two SemVer 2.0.0 versions per SemVer 2.0.0 section 11. */
export function compareSemver(a: string | SemVer, b: string | SemVer): -1 | 0 | 1 {
  const va = toSemVer(a);
  const vb = toSemVer(b);

  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;

  const pa = va.prerelease;
  const pb = vb.prerelease;
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;

  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ia = pa[i];
    const ib = pb[i];
    if (ia === undefined || ib === undefined) break;
    if (ia === ib) continue;
    const aNum = typeof ia === "number";
    const bNum = typeof ib === "number";
    if (aNum && bNum) return ia < ib ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ia < ib ? -1 : 1;
  }

  if (pa.length === pb.length) return 0;
  return pa.length < pb.length ? -1 : 1;
}

export function eqSemver(a: string | SemVer, b: string | SemVer): boolean {
  return compareSemver(a, b) === 0;
}

export function ltSemver(a: string | SemVer, b: string | SemVer): boolean {
  return compareSemver(a, b) < 0;
}

export function lteSemver(a: string | SemVer, b: string | SemVer): boolean {
  return compareSemver(a, b) <= 0;
}

export function gtSemver(a: string | SemVer, b: string | SemVer): boolean {
  return compareSemver(a, b) > 0;
}

export function gteSemver(a: string | SemVer, b: string | SemVer): boolean {
  return compareSemver(a, b) >= 0;
}

type ComparatorOp = "=" | "<" | "<=" | ">" | ">=";

interface PrimitiveComparator {
  readonly op: ComparatorOp;
  readonly semver: SemVer;
  readonly explicitPrerelease: boolean;
}

type WildcardPart = number | "*";

interface PartialVersion {
  readonly major: WildcardPart;
  readonly minor: WildcardPart | undefined;
  readonly patch: WildcardPart | undefined;
  readonly prerelease: string | undefined;
  readonly build: string | undefined;
}

const PARTIAL_RE =
  /^(<=|>=|<|>|=|\^|~)?v?(x|X|\*|0|[1-9]\d*)(?:\.(x|X|\*|0|[1-9]\d*)(?:\.(x|X|\*|0|[1-9]\d*))?)?(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function parseWildcardPart(raw: string | undefined): WildcardPart | undefined {
  if (raw === undefined) return undefined;
  if (raw === "*" || raw === "x" || raw === "X") return "*";
  return Number(raw);
}

function parsePartialToken(token: string): { op: string; version: PartialVersion } | null {
  const m = PARTIAL_RE.exec(token);
  if (!m) return null;
  const major = parseWildcardPart(m[2]);
  if (major === undefined) return null;
  const minor = parseWildcardPart(m[3]);
  const patch = parseWildcardPart(m[4]);
  // Wildcard in an earlier segment forces later segments to wildcard; reject pre-release on wildcards.
  if ((major === "*" || minor === "*" || patch === "*") && (m[5] !== undefined || m[6] !== undefined)) {
    return null;
  }
  return {
    op: m[1] ?? "",
    version: { major, minor, patch, prerelease: m[5], build: m[6] },
  };
}

function isWildcard(v: PartialVersion): boolean {
  return v.major === "*" || v.minor === "*" || v.patch === "*" || v.minor === undefined || v.patch === undefined;
}

function concreteVersion(v: PartialVersion): SemVer {
  const major = v.major === "*" ? 0 : v.major;
  const minor = v.minor === undefined || v.minor === "*" ? 0 : v.minor;
  const patch = v.patch === undefined || v.patch === "*" ? 0 : v.patch;
  return buildSemVer(major, minor, patch, v.prerelease, v.build);
}

function expandCaret(v: PartialVersion): PrimitiveComparator[] {
  if (v.major === "*") {
    return [{ op: ">=", semver: buildSemVer(0, 0, 0), explicitPrerelease: false }];
  }
  const M = v.major;
  if (v.minor === undefined || v.minor === "*") {
    return [
      { op: ">=", semver: buildSemVer(M, 0, 0), explicitPrerelease: false },
      { op: "<", semver: buildSemVer(M + 1, 0, 0, "0"), explicitPrerelease: false },
    ];
  }
  const m = v.minor;
  if (v.patch === undefined || v.patch === "*") {
    const upper = M === 0 ? buildSemVer(0, m + 1, 0, "0") : buildSemVer(M + 1, 0, 0, "0");
    return [
      { op: ">=", semver: buildSemVer(M, m, 0), explicitPrerelease: false },
      { op: "<", semver: upper, explicitPrerelease: false },
    ];
  }
  const p = v.patch;
  const lower = buildSemVer(M, m, p, v.prerelease, v.build);
  const upper =
    M > 0
      ? buildSemVer(M + 1, 0, 0, "0")
      : m > 0
        ? buildSemVer(0, m + 1, 0, "0")
        : buildSemVer(0, 0, p + 1, "0");
  return [
    { op: ">=", semver: lower, explicitPrerelease: Boolean(v.prerelease) },
    { op: "<", semver: upper, explicitPrerelease: false },
  ];
}

function expandTilde(v: PartialVersion): PrimitiveComparator[] {
  if (v.major === "*") {
    return [{ op: ">=", semver: buildSemVer(0, 0, 0), explicitPrerelease: false }];
  }
  const M = v.major;
  if (v.minor === undefined || v.minor === "*") {
    return [
      { op: ">=", semver: buildSemVer(M, 0, 0), explicitPrerelease: false },
      { op: "<", semver: buildSemVer(M + 1, 0, 0, "0"), explicitPrerelease: false },
    ];
  }
  const m = v.minor;
  if (v.patch === undefined || v.patch === "*") {
    return [
      { op: ">=", semver: buildSemVer(M, m, 0), explicitPrerelease: false },
      { op: "<", semver: buildSemVer(M, m + 1, 0, "0"), explicitPrerelease: false },
    ];
  }
  return [
    {
      op: ">=",
      semver: buildSemVer(M, m, v.patch, v.prerelease, v.build),
      explicitPrerelease: Boolean(v.prerelease),
    },
    { op: "<", semver: buildSemVer(M, m + 1, 0, "0"), explicitPrerelease: false },
  ];
}

function expandSimple(op: string, v: PartialVersion): PrimitiveComparator[] | null {
  if (op === "^") return expandCaret(v);
  if (op === "~") return expandTilde(v);

  if (v.major === "*") {
    if (op === ">" || op === "<") {
      return [{ op: "<", semver: buildSemVer(0, 0, 0, "0"), explicitPrerelease: false }];
    }
    return [{ op: ">=", semver: buildSemVer(0, 0, 0), explicitPrerelease: false }];
  }

  const M = v.major;
  if (v.minor === undefined || v.minor === "*") {
    if (op === "" || op === "=") {
      return [
        { op: ">=", semver: buildSemVer(M, 0, 0), explicitPrerelease: false },
        { op: "<", semver: buildSemVer(M + 1, 0, 0, "0"), explicitPrerelease: false },
      ];
    }
    if (op === ">=") return [{ op: ">=", semver: buildSemVer(M, 0, 0), explicitPrerelease: false }];
    if (op === "<") return [{ op: "<", semver: buildSemVer(M, 0, 0, "0"), explicitPrerelease: false }];
    if (op === "<=") return [{ op: "<", semver: buildSemVer(M + 1, 0, 0, "0"), explicitPrerelease: false }];
    if (op === ">") return [{ op: ">=", semver: buildSemVer(M + 1, 0, 0), explicitPrerelease: false }];
    return null;
  }

  const m = v.minor;
  if (v.patch === undefined || v.patch === "*") {
    if (op === "" || op === "=") {
      return [
        { op: ">=", semver: buildSemVer(M, m, 0), explicitPrerelease: false },
        { op: "<", semver: buildSemVer(M, m + 1, 0, "0"), explicitPrerelease: false },
      ];
    }
    if (op === ">=") return [{ op: ">=", semver: buildSemVer(M, m, 0), explicitPrerelease: false }];
    if (op === "<") return [{ op: "<", semver: buildSemVer(M, m, 0, "0"), explicitPrerelease: false }];
    if (op === "<=") return [{ op: "<", semver: buildSemVer(M, m + 1, 0, "0"), explicitPrerelease: false }];
    if (op === ">") return [{ op: ">=", semver: buildSemVer(M, m + 1, 0), explicitPrerelease: false }];
    return null;
  }

  const resolvedOp: ComparatorOp = op === "" ? "=" : (op as ComparatorOp);
  if (resolvedOp !== "=" && resolvedOp !== "<" && resolvedOp !== "<=" && resolvedOp !== ">" && resolvedOp !== ">=") {
    return null;
  }
  return [
    {
      op: resolvedOp,
      semver: concreteVersion(v),
      explicitPrerelease: Boolean(v.prerelease),
    },
  ];
}

function expandHyphen(leftRaw: string, rightRaw: string): PrimitiveComparator[] | null {
  const left = parsePartialToken(leftRaw);
  const right = parsePartialToken(rightRaw);
  if (!left || !right || left.op !== "" || right.op !== "") return null;

  const result: PrimitiveComparator[] = [];
  if (left.version.major === "*") {
    result.push({ op: ">=", semver: buildSemVer(0, 0, 0), explicitPrerelease: false });
  } else {
    result.push({
      op: ">=",
      semver: concreteVersion(left.version),
      explicitPrerelease: Boolean(left.version.prerelease),
    });
  }

  if (right.version.major === "*") {
    // No upper bound.
  } else if (right.version.minor === undefined || right.version.minor === "*") {
    result.push({ op: "<", semver: buildSemVer(right.version.major + 1, 0, 0, "0"), explicitPrerelease: false });
  } else if (right.version.patch === undefined || right.version.patch === "*") {
    result.push({
      op: "<",
      semver: buildSemVer(right.version.major, right.version.minor + 1, 0, "0"),
      explicitPrerelease: false,
    });
  } else {
    result.push({
      op: "<=",
      semver: concreteVersion(right.version),
      explicitPrerelease: Boolean(right.version.prerelease),
    });
  }
  return result;
}

function parseComparatorSet(clause: string): PrimitiveComparator[] | null {
  const normalized = clause
    .replace(/,/g, " ")
    .replace(/(<=|>=|<|>|=|\^|~)\s+/g, "$1")
    .trim();
  if (normalized === "") {
    return [{ op: ">=", semver: buildSemVer(0, 0, 0), explicitPrerelease: false }];
  }
  const tokens = normalized.split(/\s+/);
  const comparators: PrimitiveComparator[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const current = tokens[i];
    if (current === undefined) break;
    if (i + 2 < tokens.length && tokens[i + 1] === "-") {
      const right = tokens[i + 2];
      if (right === undefined) return null;
      const expanded = expandHyphen(current, right);
      if (!expanded) return null;
      comparators.push(...expanded);
      i += 2;
      continue;
    }
    if (current === "-") return null;
    const parsed = parsePartialToken(current);
    if (!parsed) return null;
    if (parsed.op === "" && isWildcard(parsed.version) && parsed.version.major === "*") {
      comparators.push({ op: ">=", semver: buildSemVer(0, 0, 0), explicitPrerelease: false });
      continue;
    }
    const expanded = expandSimple(parsed.op, parsed.version);
    if (!expanded) return null;
    comparators.push(...expanded);
  }
  return comparators;
}

/** Parse a SemVer/npm/GitHub range expression into comparator sets (disjunction of conjunctions). */
export function parseRange(range: string): PrimitiveComparator[][] | null {
  const trimmed = range.trim();
  if (trimmed === "") {
    return [[{ op: ">=", semver: buildSemVer(0, 0, 0), explicitPrerelease: false }]];
  }
  const clauses = trimmed.split("||");
  const sets: PrimitiveComparator[][] = [];
  for (const clause of clauses) {
    const parsed = parseComparatorSet(clause);
    if (!parsed) return null;
    sets.push(parsed);
  }
  return sets;
}

export function isValidRange(range: string): boolean {
  return parseRange(range) !== null;
}

function matchesComparator(version: SemVer, comp: PrimitiveComparator): boolean {
  const cmp = compareSemver(version, comp.semver);
  switch (comp.op) {
    case "=":
      return cmp === 0;
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
  }
}

/**
 * Evaluate whether `version` satisfies `range`.
 * Supports ^, ~, >=, <=, >, <, =, comma-separated GitHub ranges, spaces, ||, hyphens, X-ranges, and prereleases.
 * Returns false on invalid version or unparseable range (fail closed).
 */
export function satisfiesRange(
  version: string | SemVer,
  range: string,
  options?: { includePrerelease?: boolean },
): boolean {
  const parsedVersion = typeof version === "string" ? parseSemver(version) : version;
  if (!parsedVersion) return false;
  const sets = parseRange(range);
  if (!sets) return false;

  const includePre = options?.includePrerelease ?? false;
  for (const set of sets) {
    if (!set.every((comp) => matchesComparator(parsedVersion, comp))) {
      continue;
    }
    if (parsedVersion.prerelease.length > 0 && !includePre) {
      const allowedByPrereleaseTag = set.some(
        (comp) =>
          comp.explicitPrerelease &&
          comp.semver.major === parsedVersion.major &&
          comp.semver.minor === parsedVersion.minor &&
          comp.semver.patch === parsedVersion.patch,
      );
      if (!allowedByPrereleaseTag) continue;
    }
    return true;
  }
  return false;
}

/**
 * True only for exact, ^, ~, or = single-version specs.
 * Rejects git/file/link/http/tags/wildcard/x/latest/workspace:/npm: and compound ranges.
 */
export function isSupportedSpec(spec: string): boolean {
  const trimmed = spec.trim();
  if (trimmed.length === 0) return false;
  return SUPPORTED_SPEC_RE.test(trimmed);
}

/**
 * Rewrites a supported declared dependency spec to target `newVersion`, preserving ^, ~, =, or exact.
 * Throws UNSUPPORTED_DEPENDENCY if `spec` is unsupported or `newVersion` is not a valid SemVer 2.0.0.
 */
export function rewriteSpecPreservingOperator(declaredSpec: string, newVersion: string): string {
  const trimmed = declaredSpec.trim();
  if (!isSupportedSpec(trimmed)) {
    throw new PatchProofError(
      "UNSUPPORTED_DEPENDENCY",
      `unsupported dependency spec "${declaredSpec}" cannot be safely rewritten`,
    );
  }
  const parsedTarget = parseSemver(newVersion);
  if (!parsedTarget) {
    throw new PatchProofError(
      "UNSUPPORTED_DEPENDENCY",
      `target version "${newVersion}" is not valid SemVer 2.0.0`,
    );
  }
  const operator = /^(\^|~|=)/.exec(trimmed)?.[1] ?? "";
  return `${operator}${parsedTarget.version}`;
}
