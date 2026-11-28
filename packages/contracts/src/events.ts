import { z } from "zod";
import { ErrorCodeSchema } from "./errors";
import { GateNameSchema, GatePhaseSchema, GateStatusSchema } from "./gates";
import {
  ActorSchema,
  AgentStepSchema,
  AttemptNumberSchema,
  ModelCallRecordSchema,
  Sha256Schema,
  TimestampSchema,
  TriggerTypeSchema,
} from "./schemas";
import { RunStateSchema } from "./states";

export const EVENT_TYPES = [
  "RUN_CREATED",
  "STATE_CHANGED",
  "TRIAGE_DECISION",
  "DATA_CONFLICT",
  "ATTEMPT_STARTED",
  "GATE_COMPLETED",
  "CONTAINER_STARTED",
  "CONTAINER_KILLED",
  "AGENT_STEP",
  "MODEL_CALL",
  "INJECTION_SUSPECTED",
  "PATCH_PROPOSED",
  "POLICY_DENIED",
  "PUBLICATION_INTENT",
  "GITHUB_CALL",
  "GITHUB_CALL_DENIED",
  "PR_CREATED",
  "COMMENT_POSTED",
  "RECONCILIATION",
  "CANCEL_REQUESTED",
  "GLOBAL_STOP_CHANGED",
  "STOP_COMPLETED",
  "SUPERSEDED",
  "ABSTAINED",
  "RUN_FINISHED",
] as const;

export const EventTypeSchema = z.enum(EVENT_TYPES);
export type EventType = z.infer<typeof EventTypeSchema>;

/** prevHash of the first event in the chain. */
export const GENESIS_HASH = "0".repeat(64);

export const AuditEventBodySchema = z.object({
  schemaVersion: z.literal(2),
  seq: z.number().int().positive(),
  runId: z.uuid().nullable(),
  type: EventTypeSchema,
  actor: ActorSchema,
  timestamp: TimestampSchema,
  payload: z.record(z.string(), z.unknown()),
});
export type AuditEventBody = z.infer<typeof AuditEventBodySchema>;

export const AuditEventSchema = AuditEventBodySchema.extend({
  prevHash: Sha256Schema,
  hash: Sha256Schema,
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

const GenericPayloadSchema = z.record(z.string(), z.unknown());

/**
 * Payload schemas per event type. Types without an entry use a generic record until their
 * owner specifies them; specify before first use (docs/API_CONTRACTS.md section 10).
 * Payloads never carry raw untrusted text longer than 512 characters.
 */
export const EVENT_PAYLOAD_SCHEMAS: Partial<Record<EventType, z.ZodType>> = {
  RUN_CREATED: z.object({
    trigger: TriggerTypeSchema,
    alertId: z.string(),
    generation: z.number().int().min(1),
  }),
  STATE_CHANGED: z.object({
    from: RunStateSchema,
    to: RunStateSchema,
    revision: z.number().int().nonnegative(),
    reasonCode: ErrorCodeSchema.optional(),
  }),
  GATE_COMPLETED: z.object({
    gate: GateNameSchema,
    status: GateStatusSchema,
    phase: GatePhaseSchema,
    attempt: AttemptNumberSchema.optional(),
  }),
  AGENT_STEP: AgentStepSchema,
  MODEL_CALL: ModelCallRecordSchema,
  GITHUB_CALL_DENIED: z.object({
    method: z.string(),
    route: z.string(),
    reason: z.string().max(512),
  }),
  GLOBAL_STOP_CHANGED: z.object({ active: z.boolean(), actor: z.string() }),
  STOP_COMPLETED: z.object({
    stopLatencyMs: z.number().int().nonnegative(),
    containersKilled: z.number().int().nonnegative(),
    runsCancelled: z.number().int().nonnegative(),
  }),
};

export function eventPayloadSchema(type: EventType): z.ZodType {
  return EVENT_PAYLOAD_SCHEMAS[type] ?? GenericPayloadSchema;
}
