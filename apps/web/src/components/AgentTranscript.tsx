import type { AgentStep } from "@patchproof/contracts";

/** Streamed agent tool calls. Rendered as text only; untrusted strings are never HTML. */
export function AgentTranscript({ steps }: { steps: AgentStep[] }) {
  return (
    <section className="panel">
      <h2>Repair agent transcript</h2>
      <ol className="transcript">
        {steps.map((step) => (
          <li key={step.seq} className={step.ok ? "step" : "step step-failed"}>
            <code className="step-tool">{step.tool}</code>
            <span className="step-input">{JSON.stringify(step.inputRedacted)}</span>
            <span className="step-result">{step.resultSummary}</span>
            <span className="step-time">{step.durationMs} ms</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
