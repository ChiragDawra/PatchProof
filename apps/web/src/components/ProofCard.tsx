import type { SAMPLE_PROOF } from "../lib/sample-data";

export function ProofCard({ proof }: { proof: typeof SAMPLE_PROOF }) {
  const rows: Array<[string, string]> = [
    ["Advisory", proof.advisoryId],
    ["Package", `${proof.packageName} ${proof.fromVersion} → ${proof.toVersion}${proof.majorUpgrade ? " (major)" : ""}`],
    ["Base", proof.baseSha],
    ["Candidate digest", proof.candidateDigest],
    ["Attempts", String(proof.attempts)],
    ["Source edits", proof.sourceEdits],
  ];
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
      <p className="note">Draft PR only. A human reviews and merges.</p>
    </section>
  );
}
