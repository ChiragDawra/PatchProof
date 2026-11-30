import semver from "semver";
import type { TextFile } from "./tarball-docs";

const MAX_CHARS = 20_000;
const HEADING = /^(?:#{1,4}\s*)?\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:[\s(:\-–—/].*)?$/;

/**
 * The part of the changelog newer than `from` and no newer than `to`. Informational only: it is
 * untrusted text and never decides which version is safe.
 */
export function extractChangelog(files: readonly TextFile[], from: string, to: string): string {
  const file = files
    .filter((f) => /^(docs\/)?(changelog|changes|history)(\.[a-z]+)?$/i.test(f.path))
    .sort((a, b) => a.path.length - b.path.length)[0];
  if (!file) return "";

  const lines = file.content.split("\n");
  const picked: string[] = [];
  let include = false;
  let sawHeading = false;
  for (const line of lines) {
    const version = semver.valid(HEADING.exec(line.trim())?.[1] ?? "");
    if (version) {
      sawHeading = true;
      include =
        semver.valid(from) !== null &&
        semver.valid(to) !== null &&
        semver.gt(version, from) &&
        semver.lte(version, to);
    }
    if (include) picked.push(line);
  }
  // No recognizable headings: hand over the start of the file instead of nothing.
  const text = sawHeading ? picked.join("\n") : file.content;
  return text.trim().slice(0, MAX_CHARS);
}
