import assert from "node:assert/strict"
import test from "node:test"
import type {Node as ProseMirrorNode} from "prosemirror-model"
import {parseMarkdown} from "../src/editor/parse.js"
import {serialize} from "../src/editor/serialize.js"
import {schema} from "../src/editor/schema.js"
import {codeLineCount, codeToCopy, copyCodeText, gutterText, infoLabel, lineStartOffset, needsRecount} from "../src/editor/code-block-view.js"

const tick = "`".repeat(3)

function codeBlocks(doc: ProseMirrorNode): ProseMirrorNode[] {
  const blocks: ProseMirrorNode[] = []
  doc.descendants((node) => { if (node.type.name === "code_block") blocks.push(node) })
  return blocks
}

test("the gutter counts the lines the block shows, without a phantom line for the closing fence", () => {
  const source = [
    `${tick}ts\nconst a = 1\nconst b = 2\n${tick}`,
    `${tick}\n${tick}`,
    `${tick}\ntrailing blank\n\n${tick}`,
    `> ${tick}\n> quoted\n> second\n> ${tick}`,
    `- item\n\n  ${tick}sh\n  npm run dev\n  ${tick}`,
  ].join("\n\n") + "\n"
  const counts = codeBlocks(parseMarkdown(source).doc).map((node) => codeLineCount(node.textContent))
  assert.deepEqual(counts, [2, 1, 2, 2, 1])
})

test("gutter text numbers every line from 1 and widens past 99", () => {
  assert.equal(gutterText(1), "1")
  assert.equal(gutterText(3), "1\n2\n3")
  assert.equal(gutterText(100).split("\n").at(-1), "100")
  assert.equal(codeLineCount("a\r\nb"), 2)
})

test("the info label is the fence's language word", () => {
  assert.equal(infoLabel("ts"), "ts")
  assert.equal(infoLabel("  python title=\"x.py\" "), "python")
  assert.equal(infoLabel(""), "")
})

test("the copy button prefers the Clipboard API and falls back when it is missing or refused", async () => {
  const written: string[] = []
  const fallbacks: string[] = []
  const fallback = (text: string) => { fallbacks.push(text); return true }
  assert.equal(await copyCodeText("a\nb", {clipboard: {writeText: async (text) => { written.push(text) }}, fallback}), true)
  assert.deepEqual([written, fallbacks], [["a\nb"], []])
  assert.equal(await copyCodeText("denied", {clipboard: {writeText: async () => { throw new Error("NotAllowedError") }}, fallback}), true)
  assert.equal(await copyCodeText("missing", {fallback}), true)
  assert.deepEqual(fallbacks, ["denied", "missing"])
  assert.equal(await copyCodeText("x", {fallback: () => false}), false)
  assert.equal(await copyCodeText("x", {fallback: () => { throw new Error("no document") }}), false)
})

test("line numbers never reach the model, the copied text or the saved bytes", () => {
  const source = `Intro\n\n${tick}ts\nconst a = 1\nconst b = 2\n${tick}\n\n> ${tick}\n> quoted\n> ${tick}\n`
  const parsed = parseMarkdown(source)
  const [block, quoted] = codeBlocks(parsed.doc)
  assert.equal(block.textContent, "const a = 1\nconst b = 2")
  assert.equal(quoted.textContent, "quoted")
  // Copy's plain text comes from the model, exactly the block's body.
  const start = parsed.doc.child(0).nodeSize + 1
  assert.equal(parsed.doc.textBetween(start, start + block.content.size, "\n"), "const a = 1\nconst b = 2")
  assert.equal(serialize(parsed.doc, parsed.sourceOf, parsed.profile).source, source)
  // Clipboard HTML is rendered from the schema's toDOM, not the node view:
  // a `pre` whose only child is the `code` content hole, so no gutter or button.
  assert.deepEqual(schema.nodes.code_block.spec.toDOM!(block),
    ["pre", {class: "rich-block rich-code", "data-info": "ts"}, ["code", 0]])
})

test("the copy button drops an unclosed fence's final line ending, not code", () => {
  const source = `A\n\n${tick}\nunclosed\n`
  const [block] = codeBlocks(parseMarkdown(source).doc)
  assert.equal(block.attrs.closed, false)
  assert.equal(block.textContent, "unclosed\n")
  assert.equal(codeToCopy(block.textContent, false), "unclosed")
  assert.equal(codeToCopy("a\r\n", false), "a")
  assert.equal(codeToCopy("a\n\n", false), "a\n")
  assert.equal(codeToCopy("trailing blank\n", true), "trailing blank\n")
})

test("lines are recounted only when the block's text changes", () => {
  const block = schema.nodes.code_block.create({info: "ts"}, schema.text("a\nb"))
  assert.equal(needsRecount(block, block), false)
  assert.equal(needsRecount(block, schema.nodes.code_block.create({info: "js"}, schema.text("a\nb"))), false)
  assert.equal(needsRecount(block, schema.nodes.code_block.create({info: "ts"}, schema.text("a\nb\nc"))), true)
  assert.equal(needsRecount(block, schema.nodes.code_block.create({info: "ts"})), true)
})

test("a press on line number N puts the caret at the start of line N", () => {
  const text = "one\ntwo\n\nfour"
  assert.deepEqual([0, 1, 2, 3, 9].map((line) => lineStartOffset(text, line)), [0, 4, 8, 9, 9])
})
