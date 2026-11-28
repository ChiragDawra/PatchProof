import { notImplemented } from "@patchproof/contracts";
import type {
  RepairAgent,
  RepairAgentDeps,
  RepairOutcome,
  RepairSessionInput,
} from "@patchproof/contracts";

export interface AnthropicRepairAgentOptions {
  /** Default claude-opus-5-5 (docs/AGENT.md). */
  model: string;
}

/**
 * Live Claude repair agent: manual Messages API tool loop (work package C4).
 * Placeholder until implemented; it throws instead of pretending to repair anything.
 */
export class AnthropicRepairAgent implements RepairAgent {
  readonly kind = "live" as const;

  constructor(readonly options: AnthropicRepairAgentOptions) {}

  async run(
    _input: RepairSessionInput,
    _deps: RepairAgentDeps,
    _signal: AbortSignal,
  ): Promise<RepairOutcome> {
    return notImplemented("AnthropicRepairAgent.run (work package C4)");
  }
}
