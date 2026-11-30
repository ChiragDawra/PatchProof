import { useApi } from "../lib/use-api";

export function TrapResults() {
  const { data, error } = useApi<unknown>("/api/v1/trap/results", 10_000);
  return (
    <section className="panel">
      <h2>Trap Pack results</h2>
      {error?.code === "NOT_IMPLEMENTED" && (
        <p className="warning">
          Not available yet: the Trap Pack harness has not been connected to the API.
        </p>
      )}
      {error && error.code !== "NOT_IMPLEMENTED" && (
        <p className="error">
          {error.code}: {error.message}
        </p>
      )}
      {data !== null && <pre className="scroll">{JSON.stringify(data, null, 2)}</pre>}
    </section>
  );
}
