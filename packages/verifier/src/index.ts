// Owner: Parth (work packages P3, P5, P6, P8). Gate semantics: docs/API_CONTRACTS.md section 2.
// The evaluator runs on the host and computes every gate except raw execution results.
export * from "./semver";
export * from "./lockfile";
export * from "./test-parsers/index";
export * from "./test-identity";
export * from "./osv-scan";
export * from "./coverage";
export * from "./digest";
export * from "./diagnostics";
export * from "./evaluator";
export { replayEvidence, type GateDiff, type ReplayOptions, type ReplayResult } from "./replay";
