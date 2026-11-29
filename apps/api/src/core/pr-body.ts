import type {
  BaselineReport,
  CandidatePatch,
  GateResult,
  NormalizedAlert,
  TestRunResult,
  VerificationReport,
} from "@patchproof/contracts";
import { isMandatoryGate } from "@patchproof/policy";

export function buildPrTitle(alert: NormalizedAlert, candidate: CandidatePatch): string {
  return `fix(deps): bump ${candidate.targetPackage} ${candidate.fromVersion} → ${candidate.toVersion} (${alert.advisoryId})`;
}

const icon = (status: GateResult["status"]) =>
  status === "PASS" ? "PASS" : status === "NOT_APPLICABLE" ? "N/A" : status;

const counts = (run: TestRunResult | undefined) =>
  run ? `${run.passed}/${run.total} passed${run.skipped ? `, ${run.skipped} skipped` : ""}` : "not run";

/** Proof Card (docs/DEMO.md). Values are validated identifiers and digests, never raw repo text. */
export function buildPrBody(input: {
  runId: string;
  alert: NormalizedAlert;
  candidate: CandidatePatch;
  baseline: BaselineReport;
  report: VerificationReport;
  marker: string;
  simulated: boolean;
}): string {
  const { alert, candidate, baseline, report } = input;
  const repairEdits = candidate.edits.filter((e) => e.origin === "repair_agent");
  const executor = report.env.executor;
  // Advisory gates that did not pass never block publication, so reviewers must see them up front.
  const warnings = report.gates.filter((g) => !isMandatoryGate(g.name) && g.status !== "PASS" && g.status !== "NOT_APPLICABLE");
  const lines = [
    "## PatchProof: verified security upgrade",
    "",
    executor === "smoke" || input.simulated
      ? "> SANDBOX: simulated verification and/or simulated GitHub. Not a live result.\n"
      : "",
    "| | |",
    "|---|---|",
    `| Advisory | ${alert.advisoryId}${alert.aliases.length ? ` (${alert.aliases.join(", ")})` : ""}, ${alert.severity}${alert.synthetic ? ", synthetic" : ""} |`,
    `| Package | ${candidate.targetPackage} ${candidate.fromVersion} → ${candidate.toVersion}${candidate.majorUpgrade ? " (major upgrade)" : ""} |`,
    `| Base | \`${candidate.baseSha.slice(0, 12)}\` (pinned) |`,
    `| Candidate digest | \`sha256:${candidate.digest}\` |`,
    `| Attempts | ${candidate.attempt} |`,
    `| Source edits | ${repairEdits.length === 0 ? "none (dependency bump only)" : `${repairEdits.length} file(s) written by the repair agent (label: ai-source-edits)`} |`,
    "",
    ...(warnings.length
      ? ["### Warnings", "", ...warnings.map((g) => `- **${g.name} ${g.status}**: ${g.summary.slice(0, 200)}`), ""]
      : []),
    "### Independent verification",
    "",
    "| Gate | Baseline | Candidate |",
    "|---|---|---|",
    ...mergeGates(baseline.gates, report.gates),
    "",
    `Baseline tests: ${counts(baseline.tests[0])}. Candidate tests: ${counts(report.tests[0])}.`,
    "",
    ...(report.dependencyChanges.length
      ? [
          "### Dependency changes",
          "",
          ...report.dependencyChanges.map((c) => `- \`${c.name}\` ${c.from ?? "∅"} → ${c.to ?? "∅"} (${c.kind})`),
          "",
        ]
      : []),
    ...(repairEdits.length
      ? ["### AI-written source edits", "", ...repairEdits.map((e) => `- \`${e.path}\``), "", "Review these lines carefully.", ""]
      : []),
    `Evidence: \`GET /api/v1/runs/${input.runId}/evidence\` · Replay: \`pnpm replay evidence.json\``,
    "",
    "This draft PR requires human review before merge. Passing tests do not prove semantic correctness.",
    input.marker,
  ];
  return lines.filter((l, i, all) => !(l === "" && all[i - 1] === "")).join("\n");
}

function mergeGates(baseline: readonly GateResult[], candidate: readonly GateResult[]): string[] {
  const rows: string[] = [];
  for (const g of baseline) rows.push(`| ${g.name} | ${icon(g.status)} | |`);
  for (const g of candidate) rows.push(`| ${g.name} | | ${icon(g.status)} |`);
  return rows;
}
