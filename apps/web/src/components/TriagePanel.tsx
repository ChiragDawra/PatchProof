import type { RunDetail } from "../lib/types";

export function TriagePanel({ detail }: { detail: RunDetail }) {
  const { run, triage } = detail;
  return (
    <section className="panel">
      <h2>Outcome and triage</h2>
      <p className="headline">
        <span className={`state state-${run.state.toLowerCase()}`}>{run.state}</span>
        {run.reasonCode && <code> {run.reasonCode}</code>}
      </p>
      {run.diagnosis && <p className="untrusted">{run.diagnosis}</p>}
      {!triage && <p className="note">No triage decision yet.</p>}
      {triage && (
        <>
          <p>
            Score {triage.score} ·{" "}
            {triage.selectedVersion
              ? `selected ${triage.selectedVersion}${triage.majorUpgrade ? " (major upgrade)" : ""}`
              : "no version selected"}
          </p>
          {triage.dataConflicts.map((c) => (
            <p key={c} className="warning">
              Data conflict: {c}
            </p>
          ))}
          {triage.rejectedVersions.length > 0 && (
            <details>
              <summary>{triage.rejectedVersions.length} rejected version(s)</summary>
              <ul>
                {triage.rejectedVersions.map((r) => (
                  <li key={r.version}>
                    <code>{r.version}</code> {r.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}
