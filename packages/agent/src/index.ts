// Owner: Chirag (work package C4). Design: docs/SYSTEM_DESIGN.md section 7, AGENT.md.
export { FixtureRepairAgent, FIXTURE_MODEL_NAME } from "./fixture-agent";
export type { FixtureScript, FixtureScriptFinal, FixtureScriptStep } from "./fixture-agent";
export { AnthropicRepairAgent } from "./anthropic-agent";
export type { AnthropicRepairAgentOptions } from "./anthropic-agent";
export { AnthropicModelClient, estimateCostUsd } from "./model-client";
export type { ModelClient, ModelTurnRequest } from "./model-client";
export { GeminiModelClient, sanitizeSchema } from "./gemini-client";
export type { GeminiModelClientOptions } from "./gemini-client";
export { applyHunks } from "./applier";
export type { AppliedFile, ApplyResult } from "./applier";
export { redactSecrets, truncate, wrapUntrusted } from "./redact";
export { detectInjection } from "./injection";
export { SnapshotToolHost, UNREADABLE_GLOBS } from "./tool-host";
export type { ToolHostOptions, ToolHostSources } from "./tool-host";
export { TOOL_DEFINITIONS, TOOL_INPUT_SCHEMAS, isAgentToolName } from "./tools";
export { PROMPT_VERSION, SYSTEM_PROMPT, buildTaskMessage } from "./prompt";
export { RecordingModelClient, ScriptedModelClient } from "./fixture-model";
export type { RecordedTurn, ScriptedBlock, ScriptedTurn } from "./fixture-model";
