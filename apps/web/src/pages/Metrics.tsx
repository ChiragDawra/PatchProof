import type { Metrics as Data } from "../lib/types";
import { useApi } from "../lib/use-api";

const ms = (value: number | null) => (value === null ? "no data" : `${value} ms`);
const counts = (value: Record<string, number>) =>
  Object.entries(value)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ") || "none";

export function Metrics() {
  const { data, error } = useApi<Data>("/api/v1/metrics", 5000);
  const rows: Array<[string, string]> = data
    ? [
        ["Runs", String(data.runs.total)],
        ["By state", counts(data.runs.byState)],
        ["Verified PRs", String(data.verifiedPrs)],
        ["Repairs succeeded", `${data.repair.succeeded} of ${data.repair.attempted}`],
        ["Abstentions", counts(data.abstentionsByReason)],
        ["Failures", counts(data.failuresByReason)],
        ["Duplicate PRs", String(data.duplicatePrs)],
        ["Median time to verified PR", ms(data.medianTimeToVerifiedPrMs)],
        ["Stop latency p50 / max", `${ms(data.stopLatencyMs.p50)} / ${ms(data.stopLatencyMs.max)}`],
        ["Model calls", String(data.model.calls)],
        ["Model cost (estimate)", `$${data.model.costUsdEstimate}`],
      ]
    : [];
  return (
    <section className="panel">
      <h2>Metrics</h2>
      {error && (
        <p className="error">
          {error.code}: {error.message}
        </p>
      )}
      <dl className="proof">
        {rows.map(([label, value]) => (
          <div key={label} className="proof-row wide">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
