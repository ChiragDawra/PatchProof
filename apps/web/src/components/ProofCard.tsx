import { useState } from "react";
import { postControl } from "../lib/api";
import type { RunDetail } from "../lib/types";
import { safePrLink } from "../lib/view";

export function ProofCard({ detail, onRun }: { detail: RunDetail; onRun: (id: string) => void }) {
  const { run, alert, publication, attempts } = detail;
  const [message, setMessage] = useState("");
  const last = attempts.at(-1);
  const aiFiles = last?.edits.filter((e) => e.origin === "repair_agent").length ?? 0;
  const rows: Array<[string, string]> = [
    ["Advisory", `${alert.advisoryId} (${alert.severity})${alert.synthetic ? ", synthetic" : ""}`],
    [
      "Package",
      `${alert.packageName}${run.targetVersion ? ` → ${run.targetVersion}` : ""}${run.majorUpgrade ? " (major)" : ""}`,
    ],
    ["Base", run.baseSha?.slice(0, 12) ?? "not pinned yet"],
    ["Candidate digest", run.candidateDigest ? `sha256:${run.candidateDigest}` : "none yet"],
    ["Attempts", String(run.attemptCount)],
    [
      "Source edits",
      last ? (aiFiles ? `${aiFiles} file(s) by the repair agent` : "none") : "none yet",
    ],
    ["Model spend", `$${run.modelCostUsd.toFixed(4)} (${detail.modelCalls.length} calls)`],
  ];
  const link = safePrLink(publication?.prUrl);
  const finished = run.finishedAt !== null;
  const retryable = run.state === "FAILED" || run.state === "CANCELLED";

  async function act(action: "cancel" | "retry") {
    const result = await postControl<{ runId: string }>(`/api/v1/runs/${run.id}/${action}`);
    if (!result.ok) return setMessage(`${result.code}: ${result.message}`);
    setMessage(action === "cancel" ? "Cancel requested." : "Retry queued.");
    if (action === "retry") onRun(result.data.runId);
  }

  return (
    <section className="panel">
      <h2>Proof Card</h2>
      <dl className="proof">
        {rows.map(([label, value]) => (
          <div key={label} className="proof-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {publication && (
        <p>
          {publication.simulated !== false && <span className="tag">SIMULATED</span>}{" "}
          {link ? (
            <a href={link} target="_blank" rel="noreferrer">
              Draft PR #{publication.prNumber}
            </a>
          ) : (
            <span className="untrusted">
              {publication.prUrl ?? `Publication ${publication.status}`}
            </span>
          )}
        </p>
      )}
      <p className="links">
        <a href={`/api/v1/runs/${run.id}/evidence`} target="_blank" rel="noreferrer">
          Evidence JSON
        </a>
        <a href={`/api/v1/runs/${run.id}/trace`} target="_blank" rel="noreferrer">
          Trace
        </a>
      </p>
      {!finished && (
        <button type="button" className="button" onClick={() => void act("cancel")}>
          Cancel run
        </button>
      )}
      {retryable && (
        <button type="button" className="button" onClick={() => void act("retry")}>
          Retry run
        </button>
      )}
      <p className="note" role="status">
        {message}
      </p>
      <p className="note">Draft PR only. A human reviews and merges.</p>
    </section>
  );
}
