import type * as Y from "yjs"

// Turn a whole-text change into small edits, so Yjs can merge it with concurrent
// typing instead of replacing everything between the first and last difference.
// Keep in sync with the Paseo plugin's server/text-edits.mjs.

export interface TextEdit {start: number; end: number; insert: string}

const maxCells = 4_000_000

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** Edits against `before`, ascending and non-overlapping. */
export function textEdits(before: string, after: string): TextEdit[] {
  if (before === after) return []
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++
  const a = lines(before.slice(prefix, before.length - suffix))
  const b = lines(after.slice(prefix, after.length - suffix))
  if (!a.length || !b.length || (a.length + 1) * (b.length + 1) > maxCells) {
    return [{start: prefix, end: before.length - suffix, insert: after.slice(prefix, after.length - suffix)}]
  }
  // Longest common subsequence of lines, filled from the end.
  const width = b.length + 1
  const lcs = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1])
    }
  }
  // Narrow a changed block of lines to the characters that differ.
  const trim = ({start, end, insert}: TextEdit): TextEdit => {
    let p = 0
    while (start + p < end && p < insert.length && before[start + p] === insert[p]) p++
    let s = 0
    while (start + p < end - s && p < insert.length - s && before[end - 1 - s] === insert[insert.length - 1 - s]) s++
    return {start: start + p, end: end - s, insert: insert.slice(p, insert.length - s)}
  }
  const edits: TextEdit[] = []
  let i = 0, j = 0, offset = prefix
  let hunk: TextEdit | null = null
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      if (hunk) edits.push(trim(hunk))
      hunk = null
      offset += a[i].length
      i++; j++
    } else if (j < b.length && (i === a.length || lcs[i * width + j + 1] >= lcs[(i + 1) * width + j])) {
      hunk ??= {start: offset, end: offset, insert: ""}
      hunk.insert += b[j++]
    } else {
      hunk ??= {start: offset, end: offset, insert: ""}
      hunk.end += a[i].length
      offset += a[i++].length
    }
  }
  if (hunk) edits.push(trim(hunk))
  return edits
}

/** Apply edits from textEdits to a Y.Text in one transaction. */
export function applyTextEdits(text: Y.Text, edits: readonly TextEdit[], origin?: unknown): void {
  if (!edits.length) return
  text.doc!.transact(() => {
    for (const edit of [...edits].reverse()) {
      if (edit.end > edit.start) text.delete(edit.start, edit.end - edit.start)
      if (edit.insert) text.insert(edit.start, edit.insert)
    }
  }, origin)
}
