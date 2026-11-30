import type { AuditEvent } from "@patchproof/contracts";
import { useEffect, useState } from "react";
import { mergeEvents } from "./view";

export type StreamState = "connecting" | "live" | "reconnecting";

/**
 * Live audit events for one run. EventSource sends the cookie and, after a drop, Last-Event-ID,
 * so the server replays what was missed.
 */
export function useRunEvents(runId: string | null) {
  const [data, setData] = useState<{
    runId: string | null;
    events: AuditEvent[];
    state: StreamState;
  }>({
    runId: null,
    events: [],
    state: "connecting",
  });

  useEffect(() => {
    if (!runId) return;
    const source = new EventSource(`/api/v1/runs/${encodeURIComponent(runId)}/events`);
    const update = (state: StreamState, incoming: AuditEvent[] = []) =>
      setData((current) => ({
        runId,
        state,
        events: mergeEvents(current.runId === runId ? current.events : [], incoming),
      }));
    source.onopen = () => update("live");
    source.onerror = () => update("reconnecting");
    source.addEventListener("audit", (message) => {
      try {
        update("live", [JSON.parse((message as MessageEvent<string>).data) as AuditEvent]);
      } catch {
        // A malformed frame is dropped; the next one still arrives.
      }
    });
    return () => source.close();
  }, [runId]);

  const current = data.runId === runId;
  return {
    events: current ? data.events : [],
    stream: current ? data.state : ("connecting" as StreamState),
  };
}
