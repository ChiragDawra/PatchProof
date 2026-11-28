import { useState } from "react";
import { AgentTranscript } from "../components/AgentTranscript";
import { GateMatrix } from "../components/GateMatrix";
import { ModeBadges } from "../components/ModeBadges";
import { ProofCard } from "../components/ProofCard";
import { RunList } from "../components/RunList";
import { StopButton } from "../components/StopButton";
import { SAMPLE_GATES, SAMPLE_PROOF, SAMPLE_RUNS, SAMPLE_STEPS } from "../lib/sample-data";

export function MissionControl() {
  const [selectedId, setSelectedId] = useState(SAMPLE_RUNS[0]?.id ?? "");

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>PatchProof</h1>
          <p className="tagline">Dependabot finds it. PatchProof fixes it, and proves it.</p>
        </div>
        <ModeBadges mode="sandbox" model="fixture" mock />
        <StopButton />
      </header>

      <div className="banner" role="note">
        Scaffold preview: everything below is MOCK DATA. Live runs arrive with the API and SSE work
        packages.
      </div>

      <main className="grid">
        <RunList runs={SAMPLE_RUNS} selectedId={selectedId} onSelect={setSelectedId} />
        <div className="center">
          <GateMatrix rows={SAMPLE_GATES} />
          <AgentTranscript steps={SAMPLE_STEPS} />
        </div>
        <ProofCard proof={SAMPLE_PROOF} />
      </main>
    </div>
  );
}
