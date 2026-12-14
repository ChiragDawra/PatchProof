import type { Hunk } from "@patchproof/contracts";

export interface AppliedFile {
  path: string;
  before: string;
  after: string;
}

export type ApplyResult = { ok: true; files: AppliedFile[] } | { ok: false; errors: string[] };

/**
 * Trusted hunk applier. Each `find` must occur exactly once in the file's current content
 * (hunks for the same file apply in order). Produces full before/after content per file.
 */
export function applyHunks(hunks: readonly Hunk[], readBase: (path: string) => string | null): ApplyResult {
  const files = new Map<string, AppliedFile>();
  const errors: string[] = [];

  hunks.forEach((hunk, index) => {
    let file = files.get(hunk.path);
    if (!file) {
      const base = readBase(hunk.path);
      if (base === null) {
        errors.push(`hunk ${index}: ${hunk.path} does not exist in the snapshot`);
        return;
      }
      file = { path: hunk.path, before: base, after: base };
      files.set(hunk.path, file);
    }
    const count = countOccurrences(file.after, hunk.find);
    if (count === 0) {
      errors.push(`hunk ${index}: find text not found in ${hunk.path}${notFoundHint(file.after, hunk.find)}`);
      return;
    }
    if (count > 1) {
      errors.push(`hunk ${index}: find text occurs ${count} times in ${hunk.path}; include more context`);
      return;
    }
    const at = file.after.indexOf(hunk.find);
    file.after = file.after.slice(0, at) + hunk.replace + file.after.slice(at + hunk.find.length);
  });

  if (errors.length > 0) return { ok: false, errors };
  const changed = [...files.values()].filter((f) => f.after !== f.before);
  if (changed.length === 0) return { ok: false, errors: ["hunks produce no change"] };
  return { ok: true, files: changed };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

// Line prefixes the model may copy from read_file: the current `12|` form and the old padded
// `   12  ` form. Used only to explain a rejection; the applier never rewrites `find` text.
const LINE_PREFIX_RE = /^[ \t]*\d+(?:\||[ \t]{2})/;

/**
 * Explains a `find` that does not occur in the file when the most common copying mistakes would
 * have matched: read_file line numbers kept in the text, or extra leading spaces on the first line.
 * The hunk is still rejected, so the exact-match rule is unchanged.
 */
export function notFoundHint(content: string, find: string): string {
  const lines = find.split("\n");
  const numbered = lines.filter((l) => l.length > 0);
  if (numbered.length > 0 && numbered.every((l) => LINE_PREFIX_RE.test(l))) {
    const stripped = lines.map((l) => l.replace(LINE_PREFIX_RE, "")).join("\n");
    if (stripped.length > 0 && countOccurrences(content, stripped) === 1) {
      return " (it matches once without the read_file line numbers: copy only the text after the '|')";
    }
  }
  const firstLineTrimmed = find.replace(/^[ \t]+/, "");
  if (firstLineTrimmed !== find && firstLineTrimmed.length > 0 && countOccurrences(content, firstLineTrimmed) === 1) {
    return " (it matches once without the leading spaces on its first line: copy indentation exactly as it is in the file)";
  }
  return "";
}
