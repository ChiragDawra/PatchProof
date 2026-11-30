import { NpmPackageNameSchema, PatchProofError } from "@patchproof/contracts";
import type { TestProfile } from "@patchproof/contracts";

export const FORCED_NPM_REGISTRY = "https://registry.npmjs.org/";

export const CONTAINER_PATHS = {
  workspace: "/workspace",
  cache: "/cache",
  out: "/out",
  tmp: "/tmp",
  npmLogs: "/tmp/npm-logs",
  coverageDir: "/out/cov",
} as const;

export const COVERAGE_ENV: Readonly<Record<string, string>> = {
  NODE_V8_COVERAGE: CONTAINER_PATHS.coverageDir,
};

export type BuildProfileId = "tsc" | "npm_build";

export interface BuildProfile {
  readonly id: BuildProfileId;
  readonly argv: readonly string[];
}

export interface TestProfileSpec {
  readonly profile: TestProfile;
  readonly argv: readonly string[];
  readonly reporterContainerPath: string;
  readonly reporterFileName: string;
}

export type TestProfileDetection =
  | { readonly ok: true; readonly profile: TestProfile }
  | {
      readonly ok: false;
      readonly reasonCode: "NO_TESTS" | "UNSUPPORTED_TEST_PROFILE";
      readonly detail: string;
    };

export const EXEC_INSTALL_ARGV: readonly string[] = [
  "npm",
  "ci",
  "--offline",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
  "--cache",
  CONTAINER_PATHS.cache,
];

export const EXEC_BUILD_PROFILES: Readonly<Record<BuildProfileId, readonly string[]>> = {
  tsc: ["node", "node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json"],
  npm_build: ["npm", "run", "build", "--ignore-scripts"],
};

export const TEST_PROFILE_SPECS: Readonly<Record<TestProfile, TestProfileSpec>> = {
  node_test: {
    profile: "node_test",
    argv: [
      "node",
      "--test",
      "--test-reporter=junit",
      "--test-reporter-destination=/out/junit.xml",
    ],
    reporterContainerPath: "/out/junit.xml",
    reporterFileName: "junit.xml",
  },
  vitest: {
    profile: "vitest",
    argv: [
      "node",
      "node_modules/vitest/vitest.mjs",
      "run",
      "--reporter=json",
      "--outputFile=/out/vitest.json",
    ],
    reporterContainerPath: "/out/vitest.json",
    reporterFileName: "vitest.json",
  },
  jest: {
    profile: "jest",
    argv: [
      "node",
      "node_modules/jest/bin/jest.js",
      "--ci",
      "--json",
      "--outputFile=/out/jest.json",
    ],
    reporterContainerPath: "/out/jest.json",
    reporterFileName: "jest.json",
  },
};

const SEMVER_LITERAL_RE =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const UNSUPPORTED_TEST_PACKAGES = new Set([
  "mocha",
  "ava",
  "tap",
  "jasmine",
  "uvu",
  "karma",
  "playwright",
  "@playwright/test",
  "cypress",
]);

const TEST_FILE_RE =
  /(?:^|\/)(?:test|tests|__tests__)\/.*\.(?:[mc]?[jt]s|tsx|jsx)$|\.(?:test|spec)\.(?:[mc]?[jt]s|tsx|jsx)$/;

const DEFAULT_NPM_INIT_TEST_RE = /no test specified/i;

export function assertSafeNpmPackageName(pkg: string): string {
  const parsed = NpmPackageNameSchema.safeParse(pkg);
  if (!parsed.success || pkg.startsWith("-")) {
    throw new PatchProofError("INVALID_INPUT", `invalid npm package name: ${pkg}`);
  }
  return parsed.data;
}

export function assertSafeVersion(version: string): string {
  if (!SEMVER_LITERAL_RE.test(version)) {
    throw new PatchProofError("INVALID_INPUT", `invalid semver version: ${version}`);
  }
  return version;
}

export function fetchBumpArgv(packageName: string, toVersion: string): readonly string[] {
  const pkg = assertSafeNpmPackageName(packageName);
  const ver = assertSafeVersion(toVersion);
  return [
    "npm",
    "install",
    `${pkg}@${ver}`,
    "--package-lock-only",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `--registry=${FORCED_NPM_REGISTRY}`,
  ];
}

/**
 * Fixed script for the release container (see host-access.ts): makes directories deletable and files
 * readable for the host user, and skips symlinks. Entries the host owns reject chmod and need none;
 * anything still blocked surfaces as an error when the host uses it.
 */
const RELEASE_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
const stack = [process.argv[1]];
while (stack.length > 0) {
  const p = stack.pop();
  try {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) {
      try { fs.chmodSync(p, 0o777); } catch {}
      for (const name of fs.readdirSync(p)) stack.push(path.join(p, name));
    } else if (st.isFile()) {
      fs.chmodSync(p, (st.mode & 0o777) | 0o444);
    }
  } catch {}
}`;
export const RELEASE_ARGV: readonly string[] = ["node", "-e", RELEASE_SCRIPT, CONTAINER_PATHS.workspace];

export function fetchCacheArgv(): readonly string[] {
  return [
    "npm",
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--cache",
    CONTAINER_PATHS.cache,
    `--registry=${FORCED_NPM_REGISTRY}`,
  ];
}

export function detectBuildProfiles(
  manifestJson: string,
  repoFiles: readonly string[],
): BuildProfile[] {
  const profiles: BuildProfile[] = [];
  const fileSet = new Set(repoFiles);
  if (fileSet.has("tsconfig.json")) {
    profiles.push({ id: "tsc", argv: EXEC_BUILD_PROFILES.tsc });
  }
  const manifest = parseManifestObject(manifestJson);
  const scripts = isRecord(manifest?.scripts) ? manifest.scripts : undefined;
  const buildScript = scripts?.build;
  if (typeof buildScript === "string" && buildScript.trim().length > 0) {
    profiles.push({ id: "npm_build", argv: EXEC_BUILD_PROFILES.npm_build });
  }
  return profiles;
}

export function detectTestProfile(
  manifestJson: string,
  repoFiles: readonly string[],
): TestProfileDetection {
  const manifest = parseManifestObject(manifestJson);
  if (!manifest) {
    return { ok: false, reasonCode: "UNSUPPORTED_TEST_PROFILE", detail: "invalid package.json" };
  }

  const deps = new Set<string>();
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const obj = manifest[section];
    if (isRecord(obj)) {
      for (const name of Object.keys(obj)) deps.add(name);
    }
  }

  const scripts = isRecord(manifest.scripts) ? manifest.scripts : undefined;
  const testScript = typeof scripts?.test === "string" ? scripts.test.trim() : "";

  for (const unsupported of UNSUPPORTED_TEST_PACKAGES) {
    if (deps.has(unsupported)) {
      return {
        ok: false,
        reasonCode: "UNSUPPORTED_TEST_PROFILE",
        detail: `unsupported test framework "${unsupported}" in dependencies`,
      };
    }
  }
  if (/\b(?:mocha|ava|tap|jasmine|uvu|karma|playwright|cypress)\b/.test(testScript)) {
    return {
      ok: false,
      reasonCode: "UNSUPPORTED_TEST_PROFILE",
      detail: `unsupported test script "${testScript}"`,
    };
  }

  const detected = new Set<TestProfile>();
  if (
    deps.has("vitest") ||
    /\bvitest\b/.test(testScript) ||
    repoFiles.some((f) => /(?:^|\/)vitest\.config\.[mc]?[jt]s$/.test(f))
  ) {
    detected.add("vitest");
  }
  if (
    deps.has("jest") ||
    /\bjest\b/.test(testScript) ||
    repoFiles.some((f) => /(?:^|\/)jest\.config\.[mc]?[jt]s(?:on)?$/.test(f))
  ) {
    detected.add("jest");
  }

  const hasNodeTestScript = /\bnode\b[^#\n]*--test\b/.test(testScript);
  const hasTestFiles = repoFiles.some((f) => TEST_FILE_RE.test(f));
  if (hasNodeTestScript) {
    detected.add("node_test");
  } else if (detected.size === 0 && hasTestFiles) {
    if (testScript === "" || DEFAULT_NPM_INIT_TEST_RE.test(testScript)) {
      detected.add("node_test");
    } else {
      return {
        ok: false,
        reasonCode: "UNSUPPORTED_TEST_PROFILE",
        detail: `unrecognized test script "${testScript}"`,
      };
    }
  }

  if (detected.size === 0) {
    return {
      ok: false,
      reasonCode: "NO_TESTS",
      detail: "no supported test script or test files detected",
    };
  }
  if (detected.size > 1) {
    return {
      ok: false,
      reasonCode: "UNSUPPORTED_TEST_PROFILE",
      detail: `multiple test profiles detected: ${[...detected].sort().join(", ")}`,
    };
  }

  const profile = [...detected][0] as TestProfile;
  return { ok: true, profile };
}

function parseManifestObject(jsonText: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
