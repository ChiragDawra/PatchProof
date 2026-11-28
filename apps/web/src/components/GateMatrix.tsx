import type { GateStatus } from "@patchproof/contracts";
import type { GateRow } from "../lib/sample-data";

function Cell({ status }: { status?: GateStatus }) {
  if (!status) return <td className="gate-empty">·</td>;
  return <td className={`gate gate-${status.toLowerCase()}`}>{status}</td>;
}

export function GateMatrix({ rows }: { rows: GateRow[] }) {
  return (
    <section className="panel">
      <h2>Verification gates</h2>
      <table className="gates">
        <thead>
          <tr>
            <th>Gate</th>
            <th>Baseline</th>
            <th>Attempt 1 (bump)</th>
            <th>Attempt 2 (repair)</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.gate}>
              <td className="gate-name">{row.gate}</td>
              <Cell status={row.baseline} />
              <Cell status={row.attempt1} />
              <Cell status={row.attempt2} />
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
