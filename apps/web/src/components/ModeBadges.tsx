import type { Mode } from "@patchproof/contracts";

interface ModeBadgesProps {
  mode: Mode;
  model: "fixture" | "live";
  mock: boolean;
}

/** Live versus simulated must be impossible to miss (docs/DEMO.md). */
export function ModeBadges({ mode, model, mock }: ModeBadgesProps) {
  return (
    <div className="badges">
      {mock && <span className="badge badge-warn">MOCK DATA</span>}
      <span className={mode === "github" ? "badge badge-live" : "badge"}>
        {mode === "github" ? "LIVE GITHUB" : "SANDBOX"}
      </span>
      <span className={model === "live" ? "badge badge-live" : "badge"}>
        {model === "live" ? "LIVE CLAUDE" : "FIXTURE MODEL"}
      </span>
    </div>
  );
}
