import type { GateMatrixData } from "../lib/view";

export function GateMatrix({ matrix }: { matrix: GateMatrixData }) {
  return (
    <section className="panel">
      <h2>Verification gates</h2>
      {matrix.rows.length === 0 ? (
        <p className="note">No gates have completed yet.</p>
      ) : (
        <div className="scroll">
          <table className="gates">
            <thead>
              <tr>
                <th>Gate</th>
                {matrix.columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {matrix.rows.map((row) => (
                <tr key={row.gate}>
                  <td className="gate-name">{row.gate}</td>
                  {row.cells.map((cell, i) =>
                    cell ? (
                      <td
                        key={matrix.columns[i]}
                        className={`gate gate-${cell.status.toLowerCase()}`}
                        title={cell.summary}
                      >
                        {cell.status === "NOT_APPLICABLE" ? "N/A" : cell.status}
                      </td>
                    ) : (
                      <td key={matrix.columns[i]} className="gate-empty">
                        ·
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
