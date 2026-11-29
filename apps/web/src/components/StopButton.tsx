import { useState } from "react";
import { postControl } from "../lib/api";
import type { SystemStatus } from "../lib/types";

type Pending =
  { kind: "idle" } | { kind: "pending" } | { kind: "error"; code: string; message: string };

/**
 * Global kill switch. Always visible and always clickable unless a request is in flight. Shows
 * "stopped" only after the API says so; in-flight GitHub writes may still need reconciliation.
 */
export function StopButton({
  status,
  onChanged,
}: {
  status: SystemStatus | null;
  onChanged: () => void;
}) {
  const [state, setState] = useState<Pending>({ kind: "idle" });
  const [latency, setLatency] = useState<number | null>(null);
  const stopped = status?.globalStop === true;
  const shownLatency = latency ?? status?.lastStop?.stopLatencyMs ?? null;

  async function send(action: "stop" | "resume") {
    setState({ kind: "pending" });
    const result = await postControl<{ stopLatencyMs?: number }>(`/api/v1/system/${action}`);
    if (result.ok) {
      setLatency(action === "stop" ? (result.data?.stopLatencyMs ?? null) : null);
      setState({ kind: "idle" });
      onChanged();
    } else {
      setState({ kind: "error", code: result.code, message: result.message });
    }
  }

  return (
    <div className="stop">
      <button
        type="button"
        className="stop-button"
        onClick={() => void send("stop")}
        disabled={state.kind === "pending"}
      >
        {state.kind === "pending" ? "WORKING…" : "STOP EVERYTHING"}
      </button>
      {stopped && (
        <button
          type="button"
          className="button"
          onClick={() => void send("resume")}
          disabled={state.kind === "pending"}
        >
          Resume
        </button>
      )}
      <span className="stop-status" role="status">
        {stopped && <strong className="stopped">STOPPED. </strong>}
        {stopped && shownLatency !== null && `Stop latency ${shownLatency} ms`}
        {!stopped && shownLatency !== null && `Last stop ${shownLatency} ms`}
        {state.kind === "error" && (
          <span className="error">
            {" "}
            {state.code}: {state.message}
          </span>
        )}
      </span>
    </div>
  );
}
