// Turn a whole-text change into small edits, so Yjs can merge it with concurrent
// typing instead of replacing everything between the first and last difference.
// Keep in sync with markdown-editor/src/paseo/text-edits.ts.

const maxCells = 4_000_000

function lines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** Edits against `before`, ascending and non-overlapping: {start, end, insert}. */
export function textEdits(before, after) {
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
  const edits = []
  let i = 0, j = 0, offset = prefix
  let hunk = null
  const flush = () => {
    if (hunk) edits.push(trim(hunk))
    hunk = null
  }
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush()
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
  flush()
  return edits

  // Narrow a changed block of lines to the characters that differ.
  function trim({start, end, insert}) {
    let p = 0
    while (start + p < end && p < insert.length && before[start + p] === insert[p]) p++
    let s = 0
    while (start + p < end - s && p < insert.length - s && before[end - 1 - s] === insert[insert.length - 1 - s]) s++
    return {start: start + p, end: end - s, insert: insert.slice(p, insert.length - s)}
  }
}

/** Apply edits from textEdits to a Y.Text in one transaction. */
export function applyTextEdits(text, edits, origin) {
  if (!edits.length) return
  text.doc.transact(() => {
    for (const edit of [...edits].reverse()) {
      if (edit.end > edit.start) text.delete(edit.start, edit.end - edit.start)
      if (edit.insert) text.insert(edit.start, edit.insert)
    }
  }, origin)
}
