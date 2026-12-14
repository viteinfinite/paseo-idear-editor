import assert from "node:assert/strict"
import { test } from "node:test"
import * as Y from "yjs"
import { applyTextEdits, textEdits } from "../server/text-edits.mjs"

function apply(before, edits) {
  let result = before
  for (const edit of [...edits].reverse()) result = result.slice(0, edit.start) + edit.insert + result.slice(edit.end)
  return result
}

test("textEdits produces small edits that rebuild the target", () => {
  const cases = [
    ["", "abc"], ["abc", ""], ["same", "same"],
    ["a\nb\nc\nd\n", "a\nB\nc\nD\n"],
    ["one\ntwo\nthree", "zero\none\nthree\nfour"],
    ["x\n\n\ny", "x\n\ny\n"],
    ["line\r\nline\r\n", "line\r\nchanged\r\n"],
  ]
  for (const [before, after] of cases) assert.equal(apply(before, textEdits(before, after)), after)
  // Separate changes stay separate, so concurrent typing between them survives.
  assert.equal(textEdits("a\nb\nc\nd\n", "a\nB\nc\nD\n").length, 2)
})

test("applyTextEdits updates a Y.Text in place", () => {
  const doc = new Y.Doc()
  const text = doc.getText("markdown")
  text.insert(0, "alpha\nbeta\ngamma\n")
  applyTextEdits(text, textEdits(text.toString(), "alpha\nBETA\ngamma\ndelta\n"))
  assert.equal(text.toString(), "alpha\nBETA\ngamma\ndelta\n")
})
