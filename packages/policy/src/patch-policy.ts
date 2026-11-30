import { canonicalJson, isSafeRelativePath } from "@patchproof/contracts";
import type { CandidatePatch, FileEdit, PolicyResult, PolicyViolation } from "@patchproof/contracts";
import { computeCandidateDigest, sha256Hex } from "@patchproof/contracts/hash";
import { DEFAULT_AGENT_BUDGET } from "./budgets";
import { compileGlobs, matchesAny } from "./glob";
import { lineDiff } from "./line-diff";

// Rules: docs/API_CONTRACTS.md section 6. Every edit must pass every rule.

/** Never editable by the repair agent. package.json and package-lock.json only via dependency_bump. */
export const PROTECTED_GLOBS: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/vitest.config.*",
  "**/jest.config.*",
  "**/vite.config.*",
  "**/setupTests.*",
  "**/tsconfig*.json",
  "**/.babelrc*",
  "**/babel.config.*",
  "**/.swcrc",
  "**/package.json",
  "**/package-lock.json",
  "**/.npmrc",
  "**/.yarnrc*",
  ".nvmrc",
  ".node-version",
  ".github/**",
  ".git/**",
  "node_modules/**",
  "**/Dockerfile*",
  "**/docker-compose*",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/secrets*",
  "SECURITY.md",
  "CODEOWNERS",
  ".github/CODEOWNERS",
];

const PROTECTED = compileGlobs(PROTECTED_GLOBS);
const BUMP_PATHS = new Set(["package.json", "package-lock.json"]);
const SOURCE_EXTENSIONS = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx)$/;
const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

const NODE_NET_MODULES = "net|http|https|http2|dgram|tls|dns|cluster|worker_threads|vm|child_process|inspector";

/** Added lines in repair edits must not match any of these (test gaming, exfiltration, escapes). */
export const DENY_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: "process.env", pattern: /process\s*\.\s*env/ },
  { id: "NODE_ENV", pattern: /\bNODE_ENV\b/ },
  { id: "VITEST", pattern: /\bVITEST\b/ },
  { id: "JEST_WORKER_ID", pattern: /\bJEST_WORKER_ID\b/ },
  { id: "child_process", pattern: /child_process/ },
  {
    id: "network-module",
    pattern: new RegExp(`(?:require\\s*\\(|import\\s*\\(|from\\s+)\\s*['"](?:node:)?(?:${NODE_NET_MODULES})['"]`),
  },
  { id: "fetch", pattern: /\bfetch\s*\(/ },
  { id: "XMLHttpRequest", pattern: /XMLHttpRequest/ },
  { id: "WebSocket", pattern: /\bWebSocket\b/ },
  { id: "eval", pattern: /\beval\s*\(/ },
  { id: "new Function", pattern: /\bnew\s+Function\b/ },
  { id: "fs-write", pattern: /\bfs(?:\/promises)?\s*\.\s*(?:write|rm|unlink|append|chmod|chown|rename|symlink|copyFile|mkdir|cp)/ },
  { id: "writeFile", pattern: /\bwriteFile(?:Sync)?\b/ },
  { id: "globalThis", pattern: /\bglobalThis\b/ },
  { id: "__proto__", pattern: /__proto__/ },
  { id: "Object.prototype", pattern: /Object\s*\.\s*prototype/ },
  { id: "process.exit", pattern: /process\s*\.\s*exit/ },
  { id: "process.on", pattern: /process\s*\.\s*on\s*\(/ },
  { id: "url", pattern: /https?:\/\//i },
  { id: "base64-blob", pattern: /[A-Za-z0-9+/]{80,}={0,2}/ },
];

export interface PolicyBaseFile {
  sha256: string;
  content: string;
  /** false for symlinks, devices or anything that is not a plain file. */
  regularFile: boolean;
}

export interface PatchPolicyInput {
  candidate: CandidatePatch;
  /** Snapshot lookup; null when the path does not exist in the snapshot. */
  baseFile(path: string): PolicyBaseFile | null;
  /** Content addressed by edit.content; null when unavailable (fails closed). */
  afterContent(edit: FileEdit): string | null;
  editableRoots: readonly string[];
  /** Files named in verification diagnostics (repair may touch them even without importing the target). */
  diagnosticPaths?: readonly string[];
  budget?: { maxEditedFiles: number; maxChangedLines: number };
}

export function evaluatePatchPolicy(input: PatchPolicyInput): PolicyResult {
  const { candidate } = input;
  const violations: PolicyViolation[] = [];
  const violate = (rule: string, detail: string, path?: string) =>
    violations.push(path === undefined ? { rule, detail } : { rule, path, detail });
  const budget = input.budget ?? DEFAULT_AGENT_BUDGET;
  const diagnosticPaths = new Set(input.diagnosticPaths ?? []);

  if (candidate.edits.length === 0) violate("EMPTY_PATCH", "candidate has no edits");
  if (computeCandidateDigest(candidate.baseSha, candidate.edits) !== candidate.digest) {
    violate("DIGEST", "candidate digest does not match its edits");
  }

  const seen = new Set<string>();
  let repairFiles = 0;
  let repairChangedLines = 0;

  for (const edit of candidate.edits) {
    const path = edit.path;
    if (seen.has(path)) {
      violate("DUPLICATE_PATH", "path edited more than once", path);
      continue;
    }
    seen.add(path);

    if (!isSafeRelativePath(path)) {
      violate("PATH_SAFE", "path is not a normalized relative POSIX path", path);
      continue;
    }
    const base = input.baseFile(path);
    if (!base) {
      violate("FILE_EXISTS", "only existing files may be replaced", path);
      continue;
    }
    if (!base.regularFile) {
      violate("FILE_EXISTS", "target is not a regular file (symlink or special file)", path);
      continue;
    }
    if (edit.beforeSha256 !== base.sha256) {
      violate("BEFORE_DIGEST", "beforeSha256 does not match the snapshot", path);
    }
    const after = input.afterContent(edit);
    if (after === null) {
      violate("AFTER_DIGEST", "edit content is unavailable", path);
      continue;
    }
    if (sha256Hex(after) !== edit.afterSha256 || edit.content.sha256 !== edit.afterSha256) {
      violate("AFTER_DIGEST", "afterSha256 does not match the edit content", path);
    }

    if (edit.origin === "dependency_bump") {
      if (!BUMP_PATHS.has(path)) {
        violate("ORIGIN_SCOPE", "dependency bump may only change package.json and package-lock.json", path);
        continue;
      }
      const problem =
        path === "package.json"
          ? checkPackageJson(base.content, after, candidate.targetPackage)
          : checkJson(after);
      if (problem) violate(path === "package.json" ? "PACKAGE_JSON_SCOPE" : "LOCKFILE_JSON", problem, path);
      continue;
    }

    // origin: repair_agent
    repairFiles += 1;
    if (matchesAny(path, PROTECTED)) {
      violate("PROTECTED_PATH", "tests, configuration, manifests and secrets are never editable", path);
      continue;
    }
    if (!input.editableRoots.some((root) => path.startsWith(`${root}/`))) {
      violate("EDITABLE_ROOT", `path is outside editable roots (${input.editableRoots.join(", ")})`, path);
      continue;
    }
    if (!SOURCE_EXTENSIONS.test(path)) {
      violate("EXTENSION", "only JavaScript/TypeScript source files may be edited", path);
      continue;
    }
    if (!importsPackage(base.content, candidate.targetPackage) && !diagnosticPaths.has(path)) {
      violate("EDIT_RELEVANCE", "file neither imports the target package nor appears in diagnostics", path);
    }

    const diff = lineDiff(base.content, after);
    repairChangedLines += diff.added.length + diff.removed.length;
    for (const line of diff.added) {
      for (const { id, pattern } of DENY_PATTERNS) {
        if (pattern.test(line)) violate("DENY_PATTERN", `added line matches forbidden pattern "${id}"`, path);
      }
    }
    const existing = new Set(importSpecifiers(base.content));
    for (const spec of importSpecifiers(diff.added.join("\n"))) {
      const isTarget = spec === candidate.targetPackage || spec.startsWith(`${candidate.targetPackage}/`);
      if (!isTarget && !existing.has(spec)) {
        violate("NEW_IMPORT", `new import "${spec}" is not the target package or an existing import`, path);
      }
    }
  }

  if (repairFiles > budget.maxEditedFiles) {
    violate("FILE_BUDGET", `${repairFiles} repair files exceed the budget of ${budget.maxEditedFiles}`);
  }
  if (repairChangedLines > budget.maxChangedLines) {
    violate("LINE_BUDGET", `${repairChangedLines} changed lines exceed the budget of ${budget.maxChangedLines}`);
  }

  return { accepted: violations.length === 0, violations };
}

/** Structural package.json diff: only the target's spec in its existing section may change. */
function checkPackageJson(before: string, after: string, target: string): string | null {
  let b: unknown;
  let a: unknown;
  try {
    b = JSON.parse(before);
    a = JSON.parse(after);
  } catch {
    return "package.json is not valid JSON";
  }
  if (!isRecord(b) || !isRecord(a)) return "package.json must be an object";

  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if ((DEPENDENCY_SECTIONS as readonly string[]).includes(key)) continue;
    if (!sameJson(b[key], a[key])) return `field "${key}" must not change`;
  }

  const owning = DEPENDENCY_SECTIONS.filter((s) => isRecord(b[s]) && target in (b[s] as object));
  if (owning.length !== 1) return `target must be declared in exactly one dependency section (found ${owning.length})`;
  const section = owning[0] as string;

  for (const name of DEPENDENCY_SECTIONS) {
    const before = isRecord(b[name]) ? b[name] : undefined;
    const afterSection = isRecord(a[name]) ? a[name] : undefined;
    if ((before === undefined) !== (afterSection === undefined)) return `section "${name}" must not be added or removed`;
    if (!before || !afterSection) continue;
    for (const dep of new Set([...Object.keys(before), ...Object.keys(afterSection)])) {
      if (name === section && dep === target) {
        if (typeof afterSection[dep] !== "string") return "target spec must remain a string";
        continue;
      }
      if (!sameJson(before[dep], afterSection[dep])) return `dependency "${dep}" in ${name} must not change`;
    }
  }
  return null;
}

function checkJson(text: string): string | null {
  try {
    JSON.parse(text);
    return null;
  } catch {
    return "lockfile is not valid JSON";
  }
}

const IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g;

export function importSpecifiers(source: string): string[] {
  return [...source.matchAll(IMPORT_RE)].map((m) => m[2] as string);
}

export function importsPackage(source: string, pkg: string): boolean {
  return importSpecifiers(source).some((s) => s === pkg || s.startsWith(`${pkg}/`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonicalJson(a) === canonicalJson(b);
}
