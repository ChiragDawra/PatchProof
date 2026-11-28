import type { RunSummary } from "@patchproof/contracts";

interface RunListProps {
  runs: RunSummary[];
  selectedId: string;
  onSelect: (id: string) => void;
}

export function RunList({ runs, selectedId, onSelect }: RunListProps) {
  return (
    <section className="panel">
      <h2>Triage queue</h2>
      <ul className="run-list">
        {runs.map((run) => (
          <li key={run.id}>
            <button
              type="button"
              className={run.id === selectedId ? "run run-selected" : "run"}
              onClick={() => onSelect(run.id)}
            >
              <span className="run-pkg">{run.packageName}</span>
              <span className={`state state-${run.state.toLowerCase()}`}>{run.state}</span>
              <span className="run-meta">
                {run.advisoryId} · {run.severity} · attempts {run.attemptCount}
              </span>
              {run.reasonCode && <span className="run-meta">reason: {run.reasonCode}</span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
