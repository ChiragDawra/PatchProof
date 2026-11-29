import type { RunSummary } from "@patchproof/contracts";
import { useState } from "react";
import { ModeBadges } from "../components/ModeBadges";
import { OperatorBar } from "../components/OperatorBar";
import { RunList } from "../components/RunList";
import { StopButton } from "../components/StopButton";
import type { SystemStatus } from "../lib/types";
import { useApi } from "../lib/use-api";
import { Metrics } from "./Metrics";
import { RunDetail } from "./RunDetail";
import { TrapResults } from "./TrapResults";

const TABS = ["Runs", "Trap Pack", "Metrics"] as const;

export function MissionControl() {
  const [tab, setTab] = useState<(typeof TABS)[number]>("Runs");
  const [chosen, setChosen] = useState<string | null>(null);
  const [bump, setBump] = useState(0);
  const status = useApi<SystemStatus>("/api/v1/system/status", 1500, bump);
  const runs = useApi<{ runs: RunSummary[] }>("/api/v1/runs?limit=50", 2000, bump);
  const list = runs.data?.runs ?? [];
  const selectedId = chosen ?? list[0]?.id ?? null;
  const open = (id: string) => {
    setChosen(id);
    setBump((n) => n + 1);
  };
  const error = status.error ?? runs.error;

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>PatchProof</h1>
          <p className="tagline">Dependabot finds it. PatchProof fixes it, and proves it.</p>
        </div>
        <ModeBadges status={status.data} />
        <StopButton status={status.data} onChanged={() => setBump((n) => n + 1)} />
      </header>

      <OperatorBar status={status.data} onStarted={open} />
      {error && (
        <div className="banner" role="alert">
          {error.code === "UNAUTHORIZED"
            ? "Sign in with the operator token to see runs."
            : `${error.code}: ${error.message}`}
        </div>
      )}

      <nav className="tabs">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            className={t === tab ? "tab tab-on" : "tab"}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </nav>

      {tab === "Runs" && (
        <main className="grid">
          <RunList runs={list} selectedId={selectedId} onSelect={setChosen} />
          {selectedId ? (
            <RunDetail runId={selectedId} onRun={open} />
          ) : (
            <div className="panel">Start a sandbox run or wait for the poller.</div>
          )}
        </main>
      )}
      {tab === "Trap Pack" && <TrapResults />}
      {tab === "Metrics" && <Metrics />}
    </div>
  );
}
