import type { AuditEvent } from "@patchproof/contracts";
import { useEffect, useState } from "react";
import type { StreamState } from "../lib/events";
import { checkTrace, injectionFlags, type TraceCheck } from "../lib/view";

export function AuditPanel({ events, stream }: { events: AuditEvent[]; stream: StreamState }) {
  const [check, setCheck] = useState<TraceCheck | null>(null);
  useEffect(() => {
    let active = true;
    // crypto.subtle exists only on localhost or HTTPS.
    if (globalThis.crypto?.subtle)
      void checkTrace(events).then((result) => active && setCheck(result));
    return () => {
      active = false;
    };
  }, [events]);
  const flags = injectionFlags(events);
  const denied = events.filter(
    (e) => e.type === "POLICY_DENIED" || e.type === "GITHUB_CALL_DENIED",
  );

  return (
    <section className="panel">
      <h2>Safety and audit</h2>
      <p className="note">Event stream: {stream}</p>
      {flags.map((f) => (
        <p key={f.seq} className="warning">
          Injection suspected in {f.source}
        </p>
      ))}
      {denied.map((e) => (
        <p key={e.seq} className="error">
          {e.type}
        </p>
      ))}
      {check && check.checked > 0 && (
        <p className={check.badSeqs.length ? "error" : "ok"}>
          {check.badSeqs.length
            ? `Hash mismatch at event ${check.badSeqs.join(", ")}`
            : `${check.checked} event hashes verified`}
        </p>
      )}
      <details>
        <summary>{events.length} events</summary>
        <ol className="events">
          {events.map((e) => (
            <li key={e.seq}>
              <code>{e.seq}</code> {e.type} <span className="run-meta">{e.actor}</span>
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}
