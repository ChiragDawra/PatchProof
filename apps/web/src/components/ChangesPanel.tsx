import type { RunDetail } from "../lib/types";

/** Files each attempt changed and why it failed. The API does not return file contents. */
export function ChangesPanel({ attempts }: { attempts: RunDetail["attempts"] }) {
  if (attempts.length === 0) return null;
  return (
    <section className="panel">
      <h2>Changes by attempt</h2>
      {attempts.map((a) => (
        <div key={a.attempt}>
          <h3>Attempt {a.attempt}</h3>
          <ul>
            {a.edits.map((e) => (
              <li key={e.path}>
                <code>{e.path}</code>{" "}
                <span className={e.origin === "repair_agent" ? "tag tag-ai" : "tag"}>
                  {e.origin === "repair_agent" ? "written by repair agent" : "dependency bump"}
                </span>
              </li>
            ))}
          </ul>
          {a.diagnostics.map((d, i) => (
            <details key={`${d.kind}-${i}`} className="untrusted">
              <summary>
                {d.kind}
                {d.file ? ` · ${d.file}${d.line ? `:${d.line}` : ""}` : ""}:{" "}
                {d.message.split("\n", 1)[0]}
              </summary>
              {d.message}
            </details>
          ))}
        </div>
      ))}
    </section>
  );
}
