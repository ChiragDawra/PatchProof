// Owner: Shivraj. Design: docs/SYSTEM_DESIGN.md section 8.
export { CassetteKnowledgeAdapter } from "./cassette-knowledge";
export type { KnowledgeCassette } from "./cassette-knowledge";
export { LiveKnowledgeAdapter } from "./live-knowledge";
export type { LiveKnowledgeOptions } from "./live-knowledge";
export { chooseVersion, githubRange, isSupportedSpec, rewriteSpec } from "./version-selector";
export type { SelectionInput } from "./version-selector";
export { isAffected, queryOsv } from "./osv";
export { extractChangelog } from "./changelog";
export { extractTextFiles, verifyIntegrity } from "./tarball-docs";
