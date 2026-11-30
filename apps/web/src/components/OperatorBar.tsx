import { useState, type FormEvent } from "react";
import { postControl, signIn } from "../lib/api";
import type { SystemStatus } from "../lib/types";
import { useApi } from "../lib/use-api";

interface Props {
  status: SystemStatus | null;
  onStarted: (runId: string) => void;
}

/** Operator sign-in and, in sandbox mode, starting a registered fixture. */
export function OperatorBar({ status, onStarted }: Props) {
  const sandbox = status?.mode === "sandbox";
  const fixtures = useApi<{ fixtures: Array<{ id: string; description: string }> }>(
    sandbox ? "/api/v1/sandbox/fixtures" : null,
    30_000,
  );
  const [token, setToken] = useState("");
  const [chosen, setChosen] = useState("");
  const [signedIn, setSignedIn] = useState(false);
  const [message, setMessage] = useState("");
  const list = fixtures.data?.fixtures ?? [];
  const fixtureId = chosen || list[0]?.id || "";

  async function login(event: FormEvent) {
    event.preventDefault();
    const result = await signIn(token);
    setToken("");
    setSignedIn(result.ok);
    setMessage(result.ok ? "Signed in." : `${result.code}: ${result.message}`);
  }

  async function start(event: FormEvent) {
    event.preventDefault();
    const result = await postControl<{ runId: string; duplicate: boolean }>(
      "/api/v1/sandbox/runs",
      { fixtureId },
    );
    if (!result.ok) return setMessage(`${result.code}: ${result.message}`);
    setMessage(
      result.data.duplicate ? "This fixture already has a run; showing it." : "Run queued.",
    );
    onStarted(result.data.runId);
  }

  return (
    <div className="operator">
      {!signedIn && (
        <form onSubmit={(e) => void login(e)}>
          <input
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Operator token"
            aria-label="Operator token"
            autoComplete="off"
          />
          <button type="submit" className="button" disabled={!token}>
            Sign in
          </button>
        </form>
      )}
      {sandbox && (
        <form onSubmit={(e) => void start(e)}>
          <select
            value={fixtureId}
            onChange={(e) => setChosen(e.target.value)}
            aria-label="Sandbox fixture"
          >
            {list.map((f) => (
              <option key={f.id} value={f.id}>
                {f.id}: {f.description}
              </option>
            ))}
          </select>
          <button type="submit" className="button" disabled={!fixtureId}>
            Start run
          </button>
        </form>
      )}
      <span className="run-meta" role="status">
        {message}
      </span>
    </div>
  );
}
