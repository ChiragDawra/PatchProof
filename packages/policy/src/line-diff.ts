export interface LineDiff {
  added: string[];
  removed: string[];
}

/**
 * Multiset line diff: lines present in `after` but not `before` (and vice versa), counted with
 * multiplicity. Conservative for policy: every genuinely new line is reported as added.
 */
export function lineDiff(before: string, after: string): LineDiff {
  const counts = new Map<string, number>();
  for (const line of splitLines(before)) counts.set(line, (counts.get(line) ?? 0) + 1);

  const added: string[] = [];
  for (const line of splitLines(after)) {
    const n = counts.get(line) ?? 0;
    if (n > 0) counts.set(line, n - 1);
    else added.push(line);
  }

  const removed: string[] = [];
  for (const [line, n] of counts) {
    for (let i = 0; i < n; i++) removed.push(line);
  }
  return { added, removed };
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}
