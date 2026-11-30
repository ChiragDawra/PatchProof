import type { AgentStep } from "@patchproof/contracts";

/** Agent tool calls. Rendered as text only; untrusted strings are never HTML. */
export function AgentTranscript({ steps, started }: { steps: AgentStep[]; started: boolean }) {
  return (
    <section className="panel">
      <h2>Repair agent transcript</h2>
      {steps.length === 0 && (
        <p className="note">
          {started
            ? "The repair agent started but has not completed a tool call."
            : "The repair agent has not been used on this run."}
        </p>
      )}
      <ol className="transcript" start={steps[0]?.seq ?? 0}>
        {steps.map((step) => (
          <li key={step.seq}>
            <div className={step.ok ? "step" : "step step-failed"}>
              <code className="step-tool">{step.tool}</code>
              <span className="step-input">{JSON.stringify(step.inputRedacted)}</span>
              <span className="step-time">{step.durationMs} ms</span>
              <span className="step-result">
                {step.ok ? "" : "FAILED: "}
                {step.resultSummary}
              </span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
