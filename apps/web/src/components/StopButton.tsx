import { useState } from "react";
import { postControl } from "../lib/api";

type StopState =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "confirmed"; latencyMs?: number }
  | { kind: "error"; code: string; message: string };

/**
 * Global kill switch. Always visible. Shows "stopped" only after the API acknowledges it;
 * in-flight GitHub writes may still need reconciliation (docs/SAFETY.md).
 */
export function StopButton() {
  const [state, setState] = useState<StopState>({ kind: "idle" });

  async function stop() {
    setState({ kind: "pending" });
    const result = await postControl<{ stopLatencyMs?: number }>("/api/v1/system/stop");
    if (result.ok) {
      setState({ kind: "confirmed", latencyMs: result.data?.stopLatencyMs });
    } else {
      setState({ kind: "error", code: result.code, message: result.message });
    }
  }

  return (
    <div className="stop">
      <button
        type="button"
        className="stop-button"
        onClick={() => void stop()}
        disabled={state.kind === "pending"}
      >
        {state.kind === "pending" ? "STOPPING…" : "STOP EVERYTHING"}
      </button>
      <span className="stop-status" role="status">
        {state.kind === "confirmed" &&
          `Stopped${state.latencyMs !== undefined ? ` in ${state.latencyMs} ms` : ""}`}
        {state.kind === "error" && `${state.code}: ${state.message}`}
      </span>
    </div>
  );
}
