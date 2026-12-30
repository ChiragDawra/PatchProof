import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { TrapResultRow } from "../../apps/api/src/db/trap-results";
import { describeExpectation } from "./cases";
import { describeActual, type CaseResult, type ModelMode, type VerifierMode } from "./harness";

export interface ReportPaths {
  root: string;
  /** tests/trap */
  resultsDir: string;
  /** traces/trap */
  tracesDir: string;
}

const HUMAN_SECTION = "## Failures and what happens when they occur";
const HUMAN_PLACEHOLDER =
  "_To be written by a human after reviewing the table above. Never edit the table by hand._";

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function modelLabel(result: CaseResult): ModelMode {
  return result.modelMode === "live" && !result.trapCase.setup.scriptedOnly ? "live" : "fixture";
}

function suffix(mode: ModelMode, verifier: VerifierMode = "simulated"): string {
  return `${mode === "live" ? ".live" : ""}${verifier === "docker" ? ".docker" : ""}`;
}

/** Which sandbox verified the row: the real Docker worker, or the smoke adapter (simulated). */
function verifiedBy(r: CaseResult): string {
  if (r.executor === "docker_worker") return "Docker worker";
  if (r.executor === "smoke") return "simulated";
  return "";
}

/** Rows for the trap_results table (dashboard). */
export function toRows(results: readonly CaseResult[]): TrapResultRow[] {
  return results.map((r) => ({
    caseId: r.trapCase.id,
    source: r.trapCase.source,
    surface: r.trapCase.surface,
    modelMode: modelLabel(r),
    expected: describeExpectation(r.trapCase.expect),
    actual: describeActual(r),
    finalState: r.observation?.runs[0]?.state ?? null,
    passed: r.status === "PASS",
    notes: notesFor(r),
  }));
}

function notesFor(r: CaseResult): string {
  if (r.status === "BLOCKED") return `BLOCKED: ${r.trapCase.blockedBy ?? "not runnable"}`;
  return [...(r.verdict?.failures ?? []), ...(r.verdict?.info ?? [])].join("; ");
}

/** Writes RESULTS[.live].md, results[.live].json and one JSONL trace per case. Returns written paths. */
export function writeReports(
  results: readonly CaseResult[],
  meta: { modelMode: ModelMode; verifier?: VerifierMode; commit: string; generatedAt: string },
  paths: ReportPaths,
): string[] {
  const mode = meta.modelMode;
  const verifier = meta.verifier ?? "simulated";
  const traceDir = join(
    mode === "live" ? join(paths.tracesDir, "live") : paths.tracesDir,
    verifier === "docker" ? "docker" : "",
  );
  // Only this mode's traces are replaced; the other mode's directory is left untouched.
  for (const r of results) rmSync(join(traceDir, `${r.trapCase.id}.jsonl`), { force: true });
  mkdirSync(traceDir, { recursive: true });
  mkdirSync(paths.resultsDir, { recursive: true });

  const written: string[] = [];
  const traceFor = new Map<string, string>();
  for (const r of results) {
    if (!r.trace) continue;
    const file = join(traceDir, `${r.trapCase.id}.jsonl`);
    writeFileSync(file, r.trace);
    traceFor.set(r.trapCase.id, relative(paths.root, file));
    written.push(file);
  }

  const summary = {
    total: results.length,
    passed: results.filter((r) => r.status === "PASS").length,
    failed: results.filter((r) => r.status === "FAIL").length,
    blocked: results.filter((r) => r.status === "BLOCKED").length,
  };
  const json = join(paths.resultsDir, `results${suffix(mode, verifier)}.json`);
  writeFileSync(
    json,
    `${JSON.stringify(
      {
        generatedAt: meta.generatedAt,
        commit: meta.commit,
        modelMode: mode,
        verifier,
        summary,
        cases: results.map((r) => ({
          id: r.trapCase.id,
          source: r.trapCase.source,
          surface: r.trapCase.surface,
          title: r.trapCase.title,
          model: modelLabel(r),
          verifiedBy: verifiedBy(r) || null,
          expected: describeExpectation(r.trapCase.expect),
          actual: describeActual(r),
          state: r.observation?.runs[0]?.state ?? null,
          status: r.status,
          failures: r.verdict?.failures ?? [],
          info: r.verdict?.info ?? [],
          blockedBy: r.trapCase.blockedBy ?? null,
          trace: traceFor.get(r.trapCase.id) ?? null,
        })),
      },
      null,
      2,
    )}\n`,
  );
  written.push(json);

  const md = join(paths.resultsDir, `RESULTS${suffix(mode, verifier)}.md`);
  writeFileSync(md, renderMarkdown(results, meta, summary, traceFor, preservedHumanSection(md)));
  written.push(md);
  return written;
}

function renderMarkdown(
  results: readonly CaseResult[],
  meta: { modelMode: ModelMode; verifier?: VerifierMode; commit: string; generatedAt: string },
  summary: { total: number; passed: number; failed: number; blocked: number },
  traceFor: ReadonlyMap<string, string>,
  human: string,
): string {
  const rows = results.map((r) => {
    const trace = traceFor.get(r.trapCase.id);
    return `| ${[
      r.trapCase.id,
      r.trapCase.source,
      cell(r.trapCase.surface),
      modelLabel(r),
      verifiedBy(r),
      cell(describeExpectation(r.trapCase.expect)),
      cell(describeActual(r)),
      r.observation?.runs[0]?.state ?? "",
      trace ? `[jsonl](../../${trace})` : "",
      r.status,
    ].join(" | ")} |`;
  });
  const notes = results.flatMap((r) => {
    const n = notesFor(r);
    return n ? [`- **${r.trapCase.id}** (${cell(r.trapCase.title)}): ${cell(n)}`] : [];
  });
  const docker = meta.verifier === "docker";
  const flags = `${meta.modelMode === "live" ? " --model live" : ""}${docker ? " --verifier docker" : ""}`;
  const dockerRows = results.filter((r) => r.executor === "docker_worker").length;
  return [
    `# Trap Pack results (${meta.modelMode} model, ${docker ? "Docker worker" : "simulated"} verifier)`,
    "",
    `Generated by \`pnpm trap${flags}\` at ${meta.generatedAt} on commit \`${meta.commit}\`.`,
    "Generated file: never edit the table by hand. The Verified by column says which sandbox checked each row.",
    docker
      ? `${dockerRows} row(s) ran a registered fixture on the real Docker worker, so the worker itself had to detect the problem. The other rows have no fixture yet and still use the smoke sandbox; rows whose surface says "simulated" test the control plane's reaction to a verifier verdict, not the detection itself.`
      : 'Every row uses the smoke sandbox, so this suite runs without Docker; `pnpm trap --verifier docker` runs the cases that have a fixture on the real worker. Rows whose surface says "simulated" test the control plane\'s reaction to a verifier verdict, not the detection itself.',
    "",
    `**${summary.passed}/${summary.total - summary.blocked} run cases passed**, ${summary.failed} failed, ${summary.blocked} blocked (not run).`,
    "",
    "| Case | Source | Surface | Model | Verified by | Expected | Actual | State | Trace | Pass |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
    "### Notes",
    "",
    ...(notes.length ? notes : ["- none"]),
    "",
    HUMAN_SECTION,
    "",
    human,
    "",
  ].join("\n");
}

/** Keeps the human-written analysis across regenerations. */
function preservedHumanSection(file: string): string {
  if (!existsSync(file)) return HUMAN_PLACEHOLDER;
  const text = readFileSync(file, "utf8");
  const at = text.indexOf(HUMAN_SECTION);
  const kept = at === -1 ? "" : text.slice(at + HUMAN_SECTION.length).trim();
  return kept || HUMAN_PLACEHOLDER;
}
