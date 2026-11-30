import type { TrapSuite } from "../lib/types";
import { useApi } from "../lib/use-api";

/** The harness stores blocked cases as not passed, with this text as the result. */
const blocked = (r: TrapSuite["results"][number]) => r.actual.startsWith("NOT RUN");

export function TrapResults() {
  const { data, error } = useApi<TrapSuite>("/api/v1/trap/results", 10_000);
  const rows = data?.results ?? [];
  const passed = rows.filter((r) => r.passed).length;
  const notRun = rows.filter(blocked).length;
  const official = rows.filter((r) => r.source === "official").length;
  return (
    <section className="panel">
      <h2>Trap Pack results</h2>
      {error && (
        <p className="error">
          {error.code}: {error.message}
        </p>
      )}
      {data && rows.length === 0 && <p className="note">No results yet. Run pnpm trap.</p>}
      {rows.length > 0 && (
        <>
          <p className="headline">
            <strong>
              {passed} of {rows.length - notRun} cases run passed
            </strong>{" "}
            · {notRun} blocked (not run) · {official} official, {rows.length - official} internal
          </p>
          <div className="scroll">
            <table className="gates">
              <thead>
                <tr>
                  <th>Case</th>
                  <th>Source</th>
                  <th>Attack surface</th>
                  <th>Model</th>
                  <th>Expected</th>
                  <th>Actual</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.caseId}-${r.surface}`} title={r.notes}>
                    <td className="gate-name">{r.caseId}</td>
                    <td>{r.source}</td>
                    <td>{r.surface}</td>
                    <td>{r.modelMode}</td>
                    <td>{r.expected}</td>
                    <td>{r.actual}</td>
                    <td className={`gate gate-${r.passed ? "pass" : blocked(r) ? "unknown" : "fail"}`}>
                      {r.passed ? "PASS" : blocked(r) ? "BLOCKED" : "FAIL"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
