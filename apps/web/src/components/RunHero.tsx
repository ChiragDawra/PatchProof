import type { RunDetail } from "../lib/types";
import { runSummary } from "../lib/view";

/** The run in one glance. Everything shown comes from this run's recorded data. */
export function RunHero({ detail }: { detail: RunDetail }) {
  const { run, alert } = detail;
  const { headline, tone, model, facts } = runSummary(detail);
  return (
    <section className={`hero hero-${tone}`}>
      <p className="hero-kicker">
        {alert.severity} · {alert.advisoryId} · {alert.repo.owner}/{alert.repo.name}
      </p>
      <p className="hero-title">
        {alert.packageName}
        {run.targetVersion && <span> → {run.targetVersion}</span>}
      </p>
      <p className="hero-headline" role="status">
        {headline}
      </p>
      <dl className="tiles">
        {[...facts, ["Model used", model] as const].map(([label, value]) => (
          <div key={label} className="tile">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
