import assert from "node:assert/strict"
import test from "node:test"
import {MarkdownDocument, type Block} from "../src/markdown-document.js"

function block(document: MarkdownDocument, predicate: (candidate: Block) => boolean): Block {
  const found = document.blocks.find(predicate)
  assert.ok(found, "expected block was not found")
  return found
}

function sourceOf(source: string, document: MarkdownDocument, candidate: Block): string {
  return source.slice(candidate.sourceRange.start, candidate.sourceRange.end)
}

test("opening and saving is byte-identical, including all source trivia", () => {
  const tick = "`".repeat(3)
  const source = [
    "\uFEFF---",
    "title: Example",
    "# a comment-like YAML value",
    "---",
    "",
    "  ## Heading  ",
    "",
    "Paragraph with two trailing spaces  ",
    "",
    "-   first",
    "* second",
    "+ third",
    "",
    "|  Name | Value   |",
    "| :---- | ------: |",
    "|  A    | B       |",
    "",
    `${tick}javascript extra` ,
    "code  ",
    `${tick.repeat(2)}`,
    "",
    "<!-- an HTML comment -->",
    "",
    "<aside class=\"raw\">",
    "  raw HTML with indentation",
    "</aside>",
    "",
    "[incomplete link",
    "",
  ].join("\r\n")

  const document = MarkdownDocument.open(source)
  assert.equal(document.source, source)
  assert.equal(document.blocks[0].kind, "frontmatter")
  assert.equal(document.blocks[0].locked, true)
  assert.equal(document.blocks[0].syntax.lineEnding, "crlf")
  assert.ok(document.blocks.some((candidate) => candidate.kind === "table"))
  assert.ok(document.blocks.some((candidate) => candidate.kind === "comment"))
  assert.ok(document.blocks.some((candidate) => candidate.kind === "html"))
  assert.ok(document.blocks.some((candidate) => candidate.kind === "paragraph" && candidate.fingerprint.includes("incomplete")))
})

test("heading level changes patch only the heading marker", () => {
  const source = "---\ntitle: Keep me\n---\n\n  ## Heading  \n\nParagraph  \n"
  const document = MarkdownDocument.open(source)
  const heading = block(document, (candidate) => candidate.kind === "heading")
  const transaction = document.apply({type: "set-heading-level", blockId: heading.id, level: 4})

  assert.deepEqual(transaction.patches, [{
    start: source.indexOf("##"),
    end: source.indexOf("##") + 2,
    insert: "####",
    intent: "set-block-type",
  }])
  assert.equal(document.source, "---\ntitle: Keep me\n---\n\n  #### Heading  \n\nParagraph  \n")
  assert.equal(document.source.includes("Paragraph  \n"), true)
  assert.equal(document.blocks.find((candidate) => candidate.kind === "heading")?.id, heading.id)
})

test("setext headings preserve trailing spaces and switch style only when required", () => {
  const source = "Title\n===  \n\nBody\n"
  const document = MarkdownDocument.open(source)
  const heading = block(document, (candidate) => candidate.kind === "heading")

  document.apply({type: "set-heading-level", blockId: heading.id, level: 2})
  assert.equal(document.source, "Title\n---  \n\nBody\n")
  assert.equal(document.source.endsWith("Body\n"), true)

  const converted = document.apply({type: "set-heading-level", blockId: heading.id, level: 4})
  assert.equal(converted.patches[0].intent, "set-block-type")
  assert.equal(document.source, "#### Title  \n\nBody\n")
})

test("heading/paragraph block transforms are local and reject ambiguous multiline paragraphs", () => {
  const source = "One line  \n\nTwo\nlines\n"
  const document = MarkdownDocument.open(source)
  const first = block(document, (candidate) => candidate.kind === "paragraph" && candidate.fingerprint.includes("One line"))
  document.apply({type: "set-block-type", blockId: first.id, blockType: "heading", level: 2})
  assert.equal(document.source, "## One line  \n\nTwo\nlines\n")

  const heading = block(document, (candidate) => candidate.kind === "heading")
  document.apply({type: "set-block-type", blockId: heading.id, blockType: "paragraph"})
  assert.equal(document.source, "One line  \n\nTwo\nlines\n")

  const multiline = block(document, (candidate) => candidate.kind === "paragraph" && candidate.fingerprint.includes("Two"))
  assert.throws(
    () => document.apply({type: "set-block-type", blockId: multiline.id, blockType: "heading", level: 1}),
    /single-line paragraphs/,
  )
})

test("moving blocks preserves blank-line gaps and exact block spelling", () => {
  const tick = "`".repeat(3)
  const source = [
    "# First  ",
    "",
    "-   one",
    "",
    "* two",
    "",
    "|  A | B   |",
    "| --- | --- |",
    "| 1   | 2   |",
    "",
    `~~~~javascript`,
    "code  ",
    `${tick.repeat(2)}`,
    "",
    "# Last",
    "",
  ].join("\n") + "\n"
  const document = MarkdownDocument.open(source)
  const table = block(document, (candidate) => candidate.kind === "table")
  const first = block(document, (candidate) => candidate.fingerprint === "heading:First")
  const before = document.source
  const tableRaw = sourceOf(source, document, table)
  const transaction = document.apply({type: "move-block", blockId: table.id, beforeBlockId: first.id})

  assert.equal(transaction.patches.length, 1)
  assert.equal(document.source, [
    tableRaw.trimEnd(),
    "",
    "# First  ",
    "",
    "-   one",
    "",
    "* two",
    "",
    "~~~~javascript",
    "code  ",
    `${tick.repeat(2)}`,
    "",
    "# Last",
    "",
  ].join("\n") + "\n")
  assert.equal(document.source.includes("# First  \n\n-   one"), true)
  assert.equal(document.source.includes("|  A | B   |\n| --- | --- |\n| 1   | 2   |"), true)
  assert.equal(document.source.includes("~~~~javascript\ncode  \n``````"), true)
  assert.equal(before.includes("\n\n"), true)
})

test("list marker style, code fence spelling, and table bytes are indexed", () => {
  const source = [
    "-   dash",
    "",
    "+ plus",
    "",
    "1) paren",
    "",
    "2. dot",
    "",
    "~~~~~~python",
    "body",
    "~~~~~~~~",
    "",
    "|  left | right   |",
    "| :---- | -------: |",
    "| x     | y        |",
  ].join("\n") + "\n"
  const document = MarkdownDocument.open(source)
  const lists = document.blocks.filter((candidate) => candidate.kind === "bullet-list" || candidate.kind === "ordered-list")
  assert.deepEqual(lists.map((candidate) => candidate.syntax.listMarker), ["-", "+", "1)", "2."])
  const fence = block(document, (candidate) => candidate.kind === "fenced-code")
  assert.equal(fence.syntax.fenceChar, "~")
  assert.equal(fence.syntax.fenceLength, 6)
  assert.equal(fence.syntax.fenceInfo, "python")
  const table = block(document, (candidate) => candidate.kind === "table")
  assert.equal(sourceOf(source, document, table), "|  left | right   |\n| :---- | -------: |\n| x     | y        |\n")
})

test("GFM task lists, ordered lists, and unordered lists are recognized and preserved as atomic blocks", () => {
  const source = [
    "- [ ] todo",
    "- [x] done",
    "",
    "1. first",
    "2) second",
    "",
    "* unordered",
  ].join("\n") + "\n"
  const document = MarkdownDocument.open(source)
  const lists = document.blocks.filter((candidate) => candidate.kind === "bullet-list" || candidate.kind === "ordered-list")

  assert.equal(lists.length, 4)
  assert.deepEqual(lists.map((candidate) => candidate.kind), ["bullet-list", "ordered-list", "ordered-list", "bullet-list"])
  assert.equal(lists[0].syntax.taskList, true)
  assert.equal(lists[0].syntax.listMarker, "-")
  assert.equal(lists[1].syntax.orderedDelimiter, ".")
  assert.equal(lists[2].syntax.orderedDelimiter, ")")
  assert.equal(lists[3].syntax.taskList, false)
  assert.equal(document.source, source)
})

test("front matter is recognized, preserved, and never movable", () => {
  const source = "---\r\ntitle: Document\r\ncomments: keep\r\n---\r\n\r\n# Body\r\n"
  const document = MarkdownDocument.open(source)
  const frontmatter = document.blocks[0]
  const heading = block(document, (candidate) => candidate.kind === "heading")

  assert.equal(frontmatter.kind, "frontmatter")
  assert.equal(frontmatter.locked, true)
  assert.equal(sourceOf(source, document, frontmatter), "---\r\ntitle: Document\r\ncomments: keep\r\n---\r\n")
  assert.throws(
    () => document.apply({type: "move-block", blockId: frontmatter.id, beforeBlockId: heading.id}),
    /Front matter is protected/,
  )
  assert.throws(
    () => document.apply({type: "move-block", blockId: heading.id, beforeBlockId: frontmatter.id}),
    /Front matter is protected/,
  )
  assert.equal(document.source, source)
})

test("comments and raw HTML remain opaque source blocks", () => {
  const source = "<!-- keep this comment -->\n\n<div class=\"raw\">\n  indented\n</div>\n\n# Heading\n"
  const document = MarkdownDocument.open(source)
  const comment = block(document, (candidate) => candidate.kind === "comment")
  const html = block(document, (candidate) => candidate.kind === "html")
  assert.equal(sourceOf(source, document, comment), "<!-- keep this comment -->\n")
  assert.equal(sourceOf(source, document, html), "<div class=\"raw\">\n  indented\n</div>\n")

  const heading = block(document, (candidate) => candidate.kind === "heading")
  document.apply({type: "set-heading-level", blockId: heading.id, level: 2})
  assert.equal(document.source, "<!-- keep this comment -->\n\n<div class=\"raw\">\n  indented\n</div>\n\n## Heading\n")
})

test("malformed and incomplete Markdown remains editable instead of being normalized", () => {
  const tick = "`".repeat(3)
  const source = [
    "# Incomplete heading",
    "",
    "- [ ] unfinished task",
    "",
    "[link without destination",
    "",
    `${tick}js`,
    "unclosed fence  ",
  ].join("\n")
  const document = MarkdownDocument.open(source)
  assert.equal(document.source, source)
  const fence = block(document, (candidate) => candidate.kind === "fenced-code")
  assert.equal(fence.syntax.fenceChar, "`")
  assert.equal(fence.syntax.fenceLength, 3)
  assert.equal(fence.sourceRange.end, source.length)
  assert.ok(document.blocks.some((candidate) => candidate.kind === "paragraph" && candidate.fingerprint.includes("link")))
  assert.ok(document.blocks.some((candidate) => candidate.kind === "bullet-list"))
})

test("incomplete front matter is protected through EOF", () => {
  const source = "---\ntitle: still editing\n# not closed yet\n"
  const document = MarkdownDocument.open(source)
  assert.equal(document.blocks.length, 1)
  assert.equal(document.blocks[0].kind, "frontmatter")
  assert.equal(document.blocks[0].locked, true)
  assert.throws(
    () => document.apply({type: "move-block", blockId: document.blocks[0].id, beforeBlockId: null}),
    /Front matter is protected/,
  )
})

test("raw source edits use explicit ranges and preserve the rest of the document", () => {
  const source = "# Title\n\nParagraph\n\n---\n"
  const document = MarkdownDocument.open(source)
  const start = source.indexOf("Paragraph")
  const transaction = document.applySourceEdits([{start, end: start + "Paragraph".length, insert: "Changed"}])
  assert.deepEqual(transaction.patches, [{
    start,
    end: start + "Paragraph".length,
    insert: "Changed",
    intent: "source-edit",
  }])
  assert.equal(document.source, "# Title\n\nChanged\n\n---\n")
})

test("source edits retain block identity when semantic text changes", () => {
  const document = MarkdownDocument.open("First paragraph\n\nSecond paragraph\n")
  const first = block(document, (candidate) => candidate.fingerprint.includes("First paragraph"))
  const second = block(document, (candidate) => candidate.fingerprint.includes("Second paragraph"))

  document.applySourceEdits([{start: 6, end: 15, insert: "section"}])

  assert.equal(document.blocks[0].id, first.id)
  assert.equal(document.blocks[1].id, second.id)
  assert.equal(document.source, "First section\n\nSecond paragraph\n")
})
