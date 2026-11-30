import type { TestRunResult } from "@patchproof/contracts";
import { parseJsonTestReport, type JsonTestParseOptions } from "./json-report";

export type JestParseOptions = JsonTestParseOptions;

/** Parse Jest `--ci --json` output into a TestRunResult. */
export function parseJestReport(opts: JestParseOptions): TestRunResult {
  return parseJsonTestReport("jest", opts);
}
