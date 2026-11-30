import type { StepStatus } from "../lib/view";

export function Pipeline({ steps }: { steps: Array<{ step: string; status: StepStatus }> }) {
  return (
    <ol className="pipeline" aria-label="Pipeline">
      {steps.map(({ step, status }) => (
        <li
          key={step}
          className={`stage stage-${status}`}
          aria-current={status === "active" ? "step" : undefined}
        >
          {step}
        </li>
      ))}
    </ol>
  );
}
