/**
 * Which lines of a note are in a callout's body and may hold a task -- the
 * one rule for the app (which `>` lines render as tappable checkboxes) and
 * the backend (which `>` lines the checkbox write may change), so the two
 * can't disagree.
 *
 * A callout starts with `> [!type]` outside a code fence and runs through
 * every following line that starts with `>`. Its body is those following
 * lines with the leading `>` and one optional space taken off. A body line
 * may hold a task when it is one `>` deep (the body line doesn't start with
 * another `>`) and isn't inside a code fence of the body: the body's
 * fences are its own, which the note's top-level fence rule can't see
 * (`> ````). A `>` line outside any callout (a plain quote) is never one.
 *
 * Plain TypeScript, importing only from shared/ (see shared/fences.ts).
 */

import { fencedLineIndexes } from "./fences";

const CALLOUT_START_RE = /^>\s?\[!\w+\]/;

/** 0-based indexes of the callout body lines that may hold a task. */
export function calloutTaskLines(lines: string[]): Set<number> {
  const fenced = fencedLineIndexes(lines);
  const out = new Set<number>();
  let i = 0;
  while (i < lines.length) {
    if (fenced.has(i) || !CALLOUT_START_RE.test(lines[i])) {
      i++;
      continue;
    }
    const start = ++i;
    while (i < lines.length && lines[i].startsWith(">")) i++;
    const body = lines.slice(start, i).map((l) => l.replace(/^>\s?/, ""));
    const bodyFenced = fencedLineIndexes(body);
    body.forEach((l, k) => {
      if (!bodyFenced.has(k) && !l.trimStart().startsWith(">")) out.add(start + k);
    });
  }
  return out;
}
