import {strict as assert} from "node:assert"
import {test} from "node:test"
import {EditorState} from "prosemirror-state"
import {parseMarkdown} from "../src/editor/parse.js"
import {serialize} from "../src/editor/serialize.js"
import {selectionSourceContext, sourceSnapshotHash} from "../src/selection-context/source-location.js"

function context(source: string, index: number, start: number, end: number) {
  const parsed = parseMarkdown(source)
  const emitted = serialize(parsed.doc, parsed.sourceOf, parsed.profile)
  const block = emitted.blocks.find(block => block.index === index)!
  assert.equal(emitted.source, source)
  return selectionSourceContext(parsed.doc, emitted, block.from + 1 + start, block.from + 1 + end)
}

test("literal paragraph offsets distinguish repeated words and paragraphs", () => {
  const result = context("# Heading\n\nSame same\n\nSame same\n", 2, 5, 9)
  assert.equal(result.sectionHeading, "Heading")
  assert.deepEqual(result.sourceLocation, {precision: "exact", start: {line: 5, column: 6}, end: {line: 5, column: 10}, coordinateSystem: "one-based-unicode-codepoints-end-exclusive"})
})

test("formatted, escaped, and nested content explicitly use containing source block", () => {
  for (const source of ["A **bold** phrase\n", "A \\*literal\\* phrase\n", "- A nested phrase\n"]) {
    const result = context(source, 0, 2, 4)
    assert.equal(result.sourceLocation.precision, "block")
    assert.deepEqual(result.sourceLocation.start, {line: 1, column: 1})
    assert.deepEqual(result.sourceLocation.end, {line: 1, column: source.trimEnd().length + 1})
  }
})

test("Unicode codepoint columns and CRLF code positions refer to actual source", () => {
  assert.deepEqual(context("😀 word\n", 0, 3, 7).sourceLocation.start, {line: 1, column: 3})
  const code = context("# Title\r\n\r\n```js\r\n😀 a\r\nword\r\n```\r\n", 1, 6, 10)
  assert.equal(code.sourceLocation.precision, "exact")
  assert.deepEqual(code.sourceLocation.start, {line: 5, column: 1})
  assert.deepEqual(code.sourceLocation.end, {line: 5, column: 5})
})

test("multi-block selection falls back to a source block span and invalid positions are unavailable", () => {
  const parsed = parseMarkdown("first\n\nsecond\n")
  const serialized = serialize(parsed.doc, parsed.sourceOf, parsed.profile)
  const result = selectionSourceContext(parsed.doc, serialized, 2, serialized.blocks[1].from + 3)
  assert.equal(result.sourceLocation.precision, "block")
  assert.deepEqual(result.sourceLocation.end, {line: 3, column: 7})
  assert.equal(selectionSourceContext(parsed.doc, serialized, -1, 3).sourceLocation.precision, "unavailable")
})

test("snapshot hashes cover exact source bytes, including line endings", async () => {
  assert.equal(await sourceSnapshotHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  assert.notEqual(await sourceSnapshotHash("abc\n"), await sourceSnapshotHash("abc\r\n"))
})


test("identical code blocks resolve to the selected block and current edited spelling", () => {
  const source = "```text\nword word\n```\n\n```text\nword word\n```\n"
  const result = context(source, 1, 5, 9)
  assert.equal(result.sourceLocation.precision, "exact")
  assert.deepEqual(result.sourceLocation.start, {line: 6, column: 6})
  const parsed = parseMarkdown("plain\n")
  const changed = EditorState.create({doc: parsed.doc}).tr.insertText("edited ", 1).doc
  const emitted = serialize(changed, parsed.sourceOf, parsed.profile)
  assert.equal(emitted.source, "edited plain\n")
  assert.deepEqual(selectionSourceContext(changed, emitted, 8, 13).sourceLocation.start, {line: 1, column: 8})
})
