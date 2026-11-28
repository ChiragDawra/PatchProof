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
      errors.push(`hunk ${index}: find text not found in ${hunk.path}`);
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
