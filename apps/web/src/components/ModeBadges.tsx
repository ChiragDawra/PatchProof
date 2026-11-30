import type { SystemStatus } from "../lib/types";

/** Live versus simulated must be impossible to miss (docs/DEMO.md). */
export function ModeBadges({ status }: { status: SystemStatus | null }) {
  if (!status)
    return (
      <div className="badges">
        <span className="badge badge-warn">STATUS UNKNOWN</span>
      </div>
    );
  const github = status.mode === "github";
  const live = status.modelProvider !== "fixture";
  const modelLabel = status.modelProvider === "gemini" ? "GEMINI" : "CLAUDE";
  return (
    <div className="badges">
      <span className={github ? "badge badge-live" : "badge badge-warn"}>
        {github ? "LIVE GITHUB" : "SANDBOX · SIMULATED"}
      </span>
      <span className={live ? "badge badge-live" : "badge badge-warn"}>
        {live ? `SERVER MODEL: ${modelLabel}${status.modelName ? ` · ${status.modelName}` : ""}` : "SERVER MODEL: FIXTURE (SCRIPTED)"}
      </span>
      <span className="badge">
        {status.activeRuns.length} active · {status.queuedRuns} queued
      </span>
    </div>
  );
}
