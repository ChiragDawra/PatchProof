// `pnpm stop`: kill switch from the terminal (docs/SYSTEM_DESIGN.md section 12). It talks to the
// running control plane over HTTP so the stop reaches in-flight runs, containers and model streams.
import { CSRF_HEADER } from "../auth";
import { loadConfig, loadDotEnv } from "../config";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const token = config.raw.OPERATOR_TOKEN;
  if (!token) throw new Error("OPERATOR_TOKEN is not set (.env or environment)");
  const base = `http://${config.raw.HOST}:${config.raw.PORT}/api/v1`;

  const session = await fetch(`${base}/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(5_000),
  });
  if (session.status !== 204) throw new Error(`login failed: HTTP ${session.status}`);
  const cookie = (session.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  const stop = await fetch(`${base}/system/stop`, {
    method: "POST",
    headers: { cookie, [CSRF_HEADER]: "1" },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await stop.json()) as Record<string, unknown>;
  if (!stop.ok) throw new Error(`stop failed: HTTP ${stop.status} ${JSON.stringify(body)}`);
  console.log(
    `STOPPED in ${String(body.stopLatencyMs)} ms (runs cancelled: ${String(body.runsCancelled)}, containers killed: ${String(body.containersKilled)})`,
  );
  console.log("Resume requires an authenticated POST /api/v1/system/resume.");
}

main().catch((error: unknown) => {
  const cause =
    error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
  console.error(`${error instanceof Error ? error.message : String(error)}${cause}`);
  process.exit(1);
});
