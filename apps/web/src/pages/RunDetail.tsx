import { AgentTranscript } from "../components/AgentTranscript";
import { AuditPanel } from "../components/AuditPanel";
import { ChangesPanel } from "../components/ChangesPanel";
import { GateMatrix } from "../components/GateMatrix";
import { Pipeline } from "../components/Pipeline";
import { RunHero } from "../components/RunHero";
import { ProofCard } from "../components/ProofCard";
import { TriagePanel } from "../components/TriagePanel";
import { useRunEvents } from "../lib/events";
import type { RunDetail as Detail } from "../lib/types";
import { useApi } from "../lib/use-api";
import { gateMatrix, pipelineSteps } from "../lib/view";

export function RunDetail({ runId, onRun }: { runId: string; onRun: (id: string) => void }) {
  const { events, stream } = useRunEvents(runId);
  // Each new event refetches the detail at once; the interval covers a dropped stream.
  const { data, error } = useApi<Detail>(`/api/v1/runs/${runId}`, 5000, events.at(-1)?.seq ?? 0);

  if (!data) {
    return (
      <div className="panel">{error ? `${error.code}: ${error.message}` : "Loading run…"}</div>
    );
  }
  return (
    <>
      <div className="center">
        {error && (
          <p className="error">
            Showing older data. {error.code}: {error.message}
          </p>
        )}
        <RunHero detail={data} />
        <Pipeline steps={pipelineSteps(data.run.state, events)} />
        <TriagePanel detail={data} />
        <GateMatrix matrix={gateMatrix(data)} />
        <AgentTranscript
          steps={data.agentSteps}
          started={events.some((e) => e.type === "STATE_CHANGED" && e.payload.to === "REPAIRING")}
        />
        <ChangesPanel attempts={data.attempts} />
      </div>
      <div className="center">
        <ProofCard key={runId} detail={data} onRun={onRun} />
        <AuditPanel events={events} stream={stream} />
      </div>
    </>
  );
}
