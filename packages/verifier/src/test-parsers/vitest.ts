import type { TestRunResult } from "@patchproof/contracts";
import { parseJsonTestReport, type JsonTestParseOptions } from "./json-report";

export type VitestParseOptions = JsonTestParseOptions;

/** Parse Vitest `--reporter=json` output into a TestRunResult. */
export function parseVitestReport(opts: VitestParseOptions): TestRunResult {
  return parseJsonTestReport("vitest", opts);
}
