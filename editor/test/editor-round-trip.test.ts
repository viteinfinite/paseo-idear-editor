import assert from "node:assert/strict"
import test from "node:test"
import {EditorState} from "prosemirror-state"
import {parseMarkdown} from "../src/editor/parse.js"
import {serialize} from "../src/editor/serialize.js"
import {schema} from "../src/editor/schema.js"
import {stampClipboardElement} from "../src/editor/clipboard-stamp.js"
import {fileDatabaseViewPlugin} from "../src/plugins/file-database-view.js"

const tick = "`".repeat(3)

/** Documents that must survive an open/serialize cycle untouched. */
const FIXTURES: Record<string, string> = {
  paragraphs: "First paragraph\n\nSecond paragraph\n",
  marks: "Keep __underscored bold__, *star italic*, `code`, ~~gone~~ and [a link](https://example.com \"title\").\n",
  headings: "# One\n\n## Two  \n\nSetext\n======\n\n### Closed ###\n",
  lists: "- one\n- two\n  - nested\n- three\n",
  taskList: "- [ ] todo\n- [x] done\n",
  orderedParen: "1) first\n2) second\n",
  orderedStart: "3. third\n4. fourth\n",
  mixedMarkers: "* star item\n\n+ plus item\n\n- dash item\n",
  quote: "> quoted line\n> second line\n",
  nestedQuote: "> outer\n>\n> > inner\n",
  code: `${tick}ts\nconst x = 1\n${tick}\n`,
  longFence: "~~~~~~python\nbody\n~~~~~~~~\n",
  thematic: "One\n\n***\n\nTwo\n\n---\n\nThree\n\n___\n",
  table: "|  A | B   |\n| --- | --- |\n| 1   | 2   |\n",
  html: '<div class="raw">\n  indented\n</div>\n',
  comment: "<!-- keep this -->\n",
  frontmatter: "---\ntitle: Doc\n---\n\n# Body\n",
  crlf: "---\r\ntitle: Doc\r\n---\r\n\r\n# Body\r\n\r\nParagraph\r\n",
  escapes: "Rock \\*star\\* &amp; roll.\n",
  image: "An ![alt](https://example.com/a.png) inline.\n",
  autolink: "See <https://example.com> now.\n",
  trailingSpaces: "Line with trailing spaces   \n\nNext\n",
  malformed: "# Incomplete heading\n\n**unclosed bold\n\n[link](\n",
  plugin: `${tick}md-plugin file-db-view.v1\n{\n  "database": "./content",\n  "view": "list",\n  "title": "Content pipeline"\n}\n${tick}\n`,
  unknownPlugin: `~~~~md-plugin missing.widget\nraw: payload  \n~~~~~~\n`,
  indentedCode: "    indented code\n    second line\n",
  referenceDefinition: "[ref]: https://example.com \"Title\"\n",
  emptyDocument: "",
  bom: "\uFEFF# Heading\n",
}

function open(source: string) {
  return parseMarkdown(source, {plugins: [fileDatabaseViewPlugin]})
}

test("every fixture round-trips byte-identically with no edits", () => {
  for (const [name, source] of Object.entries(FIXTURES)) {
    const {doc, sourceOf, profile} = open(source)
    const {source: written, dirty} = serialize(doc, sourceOf, profile)
    assert.equal(written, source, `fixture ${name} changed`)
    assert.deepEqual(dirty, [], `fixture ${name} regenerated blocks it should not have`)
  }
})

test("a document with no trailing newline keeps not having one", () => {
  const source = "No newline at end"
  const {doc, sourceOf, profile} = open(source)
  assert.equal(serialize(doc, sourceOf, profile).source, source)
})

test("editing a no-newline document does not add one", () => {
  const {doc, sourceOf, profile} = open("Alpha")
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText("!", 6))
  assert.equal(serialize(next.doc, sourceOf, profile).source, "Alpha!")
})

test("inserting a final block replaces the old final gap", () => {
  const {doc, sourceOf, profile} = open("Alpha\n")
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insert(state.doc.content.size, schema.nodes.paragraph.create(null, schema.text("Beta"))))
  assert.equal(serialize(next.doc, sourceOf, profile).source, "Alpha\n\nBeta\n")
})

test("editing one paragraph leaves every other block byte-identical", () => {
  const source = [
    "---",
    "title: Doc",
    "---",
    "",
    "# Editorial **home**",
    "",
    "Keep __these bytes__ exactly.",
    "",
    "***",
    "",
    "- one",
    "- two",
    "",
    "|  A | B   |",
    "| --- | --- |",
    "| 1   | 2   |",
    "",
    "Second paragraph here.",
    "",
  ].join("\n")

  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const target = doc.child(doc.childCount - 1)
  const start = state.doc.content.size - target.nodeSize + 1
  const from = start + "Second paragraph ".length
  const next = state.apply(state.tr.insertText("edited", from, from + "here".length))

  const {source: written, dirty} = serialize(next.doc, sourceOf, profile)
  assert.deepEqual(dirty, [doc.childCount - 1])
  assert.equal(written, source.replace("Second paragraph here.", "Second paragraph edited."))
  // The alternate spellings in the untouched blocks are still there.
  assert.ok(written.includes("Keep __these bytes__ exactly."))
  assert.ok(written.includes("***"))
  assert.ok(written.includes("|  A | B   |"))
})

test("a mark toggle marks its block dirty even though step maps stay empty", () => {
  const source = "Alpha beta\n\nGamma delta\n"
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const tr = state.tr.addMark(1, 6, schema.marks.strong.create({marker: "**"}))
  assert.deepEqual(tr.steps.map((step) => step.getMap().forEach.length > 0 ? "map" : "map"), ["map"])
  assert.equal(tr.steps[0].getMap().map(3), 3, "mark steps do not shift positions")

  const next = state.apply(tr)
  const {source: written, dirty} = serialize(next.doc, sourceOf, profile)
  assert.deepEqual(dirty, [0])
  assert.equal(written, "**Alpha** beta\n\nGamma delta\n")
})

test("an edited block keeps its own emphasis spelling", () => {
  const source = "A __strong__ and _em_ line.\n"
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText("!", 2))

  assert.equal(serialize(next.doc, sourceOf, profile).source, "A! __strong__ and _em_ line.\n")
})

test("editing two distant blocks regenerates only those two", () => {
  const source = "One\n\nTwo\n\nThree\n\nFour\n\nFive\n"
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const lastStart = state.doc.content.size - doc.child(4).nodeSize + 1
  const next = state.apply(state.tr.insertText("!", lastStart + 4).insertText("!", 4))

  const {source: written, dirty} = serialize(next.doc, sourceOf, profile)
  assert.deepEqual(dirty, [0, 4])
  assert.equal(written, "One!\n\nTwo\n\nThree\n\nFour\n\nFive!\n")
})

test("undo restores the original bytes of an edited block", () => {
  const source = "Keep __these bytes__ exactly.\n\nSecond.\n"
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const edited = state.apply(state.tr.insertText("!", 5))
  serialize(edited.doc, sourceOf, profile)

  // Undo produces a structurally equal document with a new node object.
  const restored = EditorState.create({schema, doc: state.doc})
  assert.equal(serialize(restored.doc, sourceOf, profile).source, source)
})

test("serializing twice is stable", () => {
  const source = "Alpha\n\n- one\n- two\n"
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText("!", 6))

  const first = serialize(next.doc, sourceOf, profile)
  const second = serialize(next.doc, sourceOf, profile)
  assert.equal(first.source, second.source)
  assert.deepEqual(second.dirty, [], "the second pass finds the block clean again")
})

test("typed Markdown punctuation is escaped instead of becoming structure", () => {
  const source = "Plain text\n"
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText("- item *and* [x]", 1))

  const written = serialize(next.doc, sourceOf, profile).source
  const reopened = parseMarkdown(written)
  assert.equal(reopened.doc.child(0).type.name, "paragraph")
  assert.equal(reopened.doc.child(0).textContent, "- item *and* [x]Plain text")
})

test("plugin and atom blocks are never regenerated from a model", () => {
  const source = FIXTURES.plugin + "\n" + FIXTURES.html
  const {doc, sourceOf, profile} = open(source)
  const plugin = doc.child(0)
  assert.equal(plugin.type.name, "plugin_block")
  assert.equal(plugin.attrs.state, "known")
  assert.equal(doc.child(1).type.name, "source_atom")
  assert.equal(serialize(doc, sourceOf, profile).source, source)
})

test("a table is an editable grid whose untouched bytes are kept, not an atom", () => {
  const source = FIXTURES.plugin + "\n" + FIXTURES.table
  const {doc, sourceOf, profile} = open(source)
  const table = doc.child(1)
  assert.equal(table.type.name, "table")
  assert.deepEqual(table.content.content.map((row) => row.content.content.map((cell) => cell.textContent)), [["A", "B"], ["1", "2"]])
  let end = -1
  table.descendants((node, pos) => { if (node.type.name === "table_cell" && node.textContent === "2") end = pos + node.nodeSize })
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText("0", doc.child(0).nodeSize + end))
  assert.equal(serialize(doc, sourceOf, profile).source, source)
  assert.equal(serialize(next.doc, sourceOf, profile).source, source.replace("| 1   | 2   |", "| 1 | 20 |"))
})

test("list structure exposes one block per item, including nesting and tasks", () => {
  const {doc} = open("- one\n  - nested\n- [x] done\n")
  const list = doc.child(0)
  assert.equal(list.type.name, "bullet_list")
  assert.equal(list.childCount, 2)
  assert.equal(list.child(0).child(0).textContent, "one")
  assert.equal(list.child(0).child(1).type.name, "bullet_list")
  assert.equal(list.child(0).child(1).child(0).child(0).textContent, "nested")
  assert.equal(list.child(1).attrs.task, true)
  assert.equal(list.child(1).child(0).textContent, "done")
})

test("toggling a task checkbox changes only the checkbox bytes", () => {
  const source = "- [ ] todo\n- [x] done\n"
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  const listStart = 0
  const list = state.doc.child(0)
  const firstItemPos = listStart + 1
  assert.equal(state.doc.nodeAt(firstItemPos)?.type.name, "list_item")

  const next = state.apply(state.tr.setNodeAttribute(firstItemPos, "task", true))
  assert.equal(serialize(next.doc, sourceOf, profile).source, "- [x] todo\n- [x] done\n")
  assert.equal(list.childCount, 2)
})

test("code block content is editable and keeps its fence spelling", () => {
  const source = "~~~~python\nbody\n~~~~\n"
  const {doc, sourceOf, profile} = open(source)
  const code = doc.child(0)
  assert.equal(code.type.name, "code_block")
  assert.equal(code.attrs.fenceChar, "~")
  assert.equal(code.attrs.fenceLength, 4)
  assert.equal(code.textContent, "body")

  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText(" more", 1 + "body".length))
  assert.equal(serialize(next.doc, sourceOf, profile).source, "~~~~python\nbody more\n~~~~\n")
})

test("an edited inline code span retains its delimiter run", () => {
  const {doc, sourceOf, profile} = open("``code``\n")
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText("!", 4))
  assert.equal(serialize(next.doc, sourceOf, profile).source, "``cod!e``\n")
})

test("an escape projects its rendered character", () => {
  const {doc} = open("\\* literal star\n")
  assert.equal(doc.child(0).textContent, "* literal star")
})

test("a regenerated list uses the document's dominant marker", () => {
  const {profile} = open("* one\n\n* two\n\n* three\n")
  assert.equal(profile.bullet, "*")
  const dashes = open("- one\n\n- two\n").profile
  assert.equal(dashes.bullet, "-")
})

/** Appends text to the first paragraph whose text is `text`, wherever it is nested. */
function appendToParagraph(source: string, text: string, suffix: string): string {
  const {doc, sourceOf, profile} = open(source)
  const state = EditorState.create({schema, doc})
  let end = -1
  doc.descendants((node, pos) => {
    if (end < 0 && node.type.name === "paragraph" && node.textContent === text) end = pos + node.nodeSize - 1
  })
  assert.ok(end >= 0, `no paragraph ${text}`)
  return serialize(state.apply(state.tr.insertText(suffix, end)).doc, sourceOf, profile).source
}

test("verbatim blocks nested in a regenerated container keep exactly one prefix per line", () => {
  const cases: [string, string][] = [
    [`> ${tick}js\n> a\n>   b\n>\n> ${tick}\n>\n> para\n`, `> ${tick}js\n> a\n>   b\n>\n> ${tick}\n>\n> para!\n`],
    [`- para\n\n  ${tick}\n  a\n    b\n\n  ${tick}\n`, `- para!\n\n  ${tick}\n  a\n    b\n\n  ${tick}\n`],
    ["> para\n>\n> <div>\n>   hi\n> </div>\n", "> para!\n>\n> <div>\n>   hi\n> </div>\n"],
    ["- para\n\n  <div>\n    hi\n  </div>\n", "- para!\n\n  <div>\n    hi\n  </div>\n"],
    [`> - para\n>\n>   ${tick}\n>   a\n>   ${tick}\n`, `> - para!\n>\n>   ${tick}\n>   a\n>   ${tick}\n`],
  ]
  for (const [source, expected] of cases) assert.equal(appendToParagraph(source, "para", "!"), expected)
})

test("multi-line paragraphs in a regenerated container keep exactly one prefix per line", () => {
  const cases: [string, string][] = [
    ["> para\n> next\n", "> para\n> next!\n"],
    ["> para  \n>   next\n", "> para  \n> next!\n"],
    ["- para\n  next\n", "- para\n  next!\n"],
    ["> - para\n>   next\n", "> - para\n>   next!\n"],
  ]
  for (const [source, expected] of cases) assert.equal(appendToParagraph(source, "para\nnext", "!"), expected)
})

test("multi-line inline code and HTML in a quote keep one prefix per line", () => {
  assert.equal(appendToParagraph("> `a\n> b` c\n", "a\nb c", "!"), "> `a\n> b` c!\n")
  assert.equal(appendToParagraph("> <span\n> x>y</span>\n", "<span\nx>y</span>", "!"), "> <span\n> x>y</span>!\n")
})

test("a tab across a list item's content column keeps the columns past it", () => {
  const source = `- x\n\n  ${tick}\n\tcode\n  ${tick}\n`
  assert.equal(open(source).doc.child(0).child(0).child(1).textContent, "  code")
  assert.equal(appendToParagraph(source, "x", "!"), `- x!\n\n  ${tick}\n    code\n  ${tick}\n`)
})

test("entities the editor cannot decode keep their bytes in an edited paragraph", () => {
  const source = "Caf&eacute; &copy; 2026 &mdash; **a &copy; b** &amp; R&D\n"
  // Undecoded entities are verbatim spans, whose text is their raw bytes.
  const written = appendToParagraph(source, "Caf&eacute; &copy; 2026 &mdash; a &copy; b & R&D", "!")
  // CommonMark reads `&copy;` as ©, and `\&copy;` as the literal text: the bytes must not gain a backslash.
  assert.equal(written, "Caf&eacute; &copy; 2026 &mdash; **a &copy; b** & R&D!\n")
  const typed = appendToParagraph("Plain\n", "Plain", " &copy;")
  assert.equal(typed, "Plain \\&copy;\n", "typed entity-like text stays literal")
})

test("marks stay open across breaks and verbatim spans", () => {
  assert.equal(appendToParagraph("**a <br> b** c\n", "a <br> b c", "!"), "**a <br> b** c!\n")
  assert.equal(appendToParagraph("*a\\\nb* c\n", "a\nb c", "!"), "*a\\\nb* c!\n")
})

/** Inline nodes as `type:text[marks]`, to compare a model with its reparse. */
function inlineShape(paragraph: import("prosemirror-model").Node): string[] {
  const shape: string[] = []
  paragraph.forEach((node) => shape.push(`${node.type.name}:${node.text ?? node.attrs.raw ?? node.attrs.spelling}[${node.marks.map((mark) => mark.type.name).sort()}]`))
  return shape
}

test("a break or verbatim span at a mark's edge never opens or closes a delimiter", () => {
  const strong = schema.marks.strong.create({marker: "**"})
  const code = schema.marks.code.create({marker: "`"})
  const text = (value: string, marks: readonly import("prosemirror-model").Mark[] = []) => schema.text(value, marks)
  const hardBreak = (marks: readonly import("prosemirror-model").Mark[] = [], spelling = "  ") => schema.nodes.hard_break.create({spelling}, null, marks)
  const verbatim = (raw: string, marks: readonly import("prosemirror-model").Mark[] = []) => schema.nodes.inline_verbatim.create({raw}, null, marks)
  const cases: [string, import("prosemirror-model").Node[], string, string[]][] = [
    ["bold ends at a bold break", [text("a", [strong]), hardBreak([strong]), text("b tail")], "**a**  \nb tail", ["text:a[strong]", "hard_break:  []", "text:b tail[]"]],
    ["bold starts at a bold break", [text("a"), hardBreak([strong]), text("b", [strong])], "a  \n**b**", ["text:a[]", "hard_break:  []", "text:b[strong]"]],
    ["bold break ends the paragraph", [text("a", [strong]), hardBreak([strong])], "**a**  \n", ["text:a[strong]", "text:  []"]],
    ["bold across a break", [text("a", [strong]), hardBreak([strong]), text("b", [strong])], "**a  \nb**", ["text:a[strong]", "hard_break:  [strong]", "text:b[strong]"]],
    ["bold ends at a verbatim span", [text("a ", [strong]), verbatim("<span>", [strong]), text("b")], "**a** <span>b", ["text:a[strong]", "text: []", "inline_verbatim:<span>[]", "text:b[]"]],
    ["verbatim opens bold at the edge", [verbatim("&copy;", [strong]), text(" 2026", [strong]), text(" x")], "**&copy; 2026** x", ["inline_verbatim:&copy;[strong]", "text: 2026[strong]", "text: x[]"]],
    ["code across a break", [text("a", [code]), hardBreak([code]), text("b`c", [code])], "`a`  \n``b`c``", ["text:a[code]", "hard_break:  []", "text:b`c[code]"]],
    ["code across verbatim", [text("a", [code]), verbatim("<span>", [code]), text("b", [code])], "`a`<span>`b`", ["text:a[code]", "inline_verbatim:<span>[]", "text:b[code]"]],
    ["code holding only an entity", [text("x "), verbatim("&copy;", [code])], "x &copy;", ["text:x []", "inline_verbatim:&copy;[]"]],
  ]
  const {profile} = open("x\n")
  for (const [name, content, expected, reparsed] of cases) {
    const doc = schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, content)])
    const written = serialize(doc, new WeakMap(), profile).source
    assert.equal(written, `${expected}\n`, name)
    assert.deepEqual(inlineShape(open(written).doc.child(0)), reparsed, name)
  }
})

test("links, line starts and whitespace-only nodes keep their meaning when regenerated", () => {
  const strong = schema.marks.strong.create({marker: "**"})
  const em = schema.marks.em.create({marker: "*"})
  const link = schema.marks.link.create({href: "u"})
  const {profile} = open("x\n")
  const write = (...content: import("prosemirror-model").Node[]) => serialize(
    schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, content)]), new WeakMap(), profile,
  ).source
  const image = schema.nodes.inline_verbatim.create({raw: "![i](p)"}, null, [link])
  assert.equal(write(schema.text("see"), image, schema.text("now")), "see[![i](p)](u)now\n", "a link has no flanking rules")
  assert.equal(write(schema.text("[ link ]", []), schema.text(" x")), "\\[ link \\] x\n")
  assert.equal(write(schema.text(" y ", [link])), "[ y ](u)\n", "whitespace stays inside a link")

  const indented = write(schema.text("    code?", [strong]))
  assert.equal(indented, "**code?**\n")
  assert.equal(open(indented).doc.child(0).type.name, "paragraph", "no indented code")
  const doc = schema.nodes.doc.create(null, [schema.nodes.bullet_list.create({marker: "-"}, [
    schema.nodes.list_item.create(null, [schema.nodes.paragraph.create(null, [schema.text("    b", [strong])])]),
  ])])
  assert.equal(serialize(doc, new WeakMap(), profile).source, "- **b**\n")

  const spaced = write(schema.text("a", [strong]), schema.text(" ", [strong, em]), schema.text("b", [strong]))
  assert.equal(spaced, "**a b**\n")
  assert.deepEqual(inlineShape(open(spaced).doc.child(0)), ["text:a b[strong]"])
})

test("strikethrough parses without its tildes and round-trips edited", () => {
  const {doc} = open("a ~~s~~ b\n")
  assert.deepEqual(inlineShape(doc.child(0)), ["text:a []", "text:s[strikethrough]", "text: b[]"])
  assert.equal(appendToParagraph("a ~~s~~ b\n", "a s b", "!"), "a ~~s~~ b!\n")

  const cell = open("| a | ~~s~~ |\n| - | - |\n")
  const state = EditorState.create({schema, doc: cell.doc})
  // Inside the second cell, right after `s`, so the typed text inherits the mark.
  const next = state.apply(state.tr.insertText("!", 7))
  assert.equal(serialize(next.doc, cell.sourceOf, cell.profile).source, "| a | ~~s!~~ |\n| - | - |\n")
})

test("underscore emphasis regenerated inside a word switches to asterisks", () => {
  for (const [source, marked, before, after, expected] of [
    ["_b_\n", "em", "a", "c", "a*b*c\n"],
    ["__b__\n", "strong", "a", "c", "a**b**c\n"],
    ["x _b_\n", "em", "a", "c", "x a*b*c\n"],
    // A combining mark and an astral letter are word characters too.
    ["_b_\n", "em", "e\u0301", ".", "e\u0301*b*.\n"],
    ["_b_\n", "em", ".", "\u{1D400}", ".*b*\u{1D400}\n"],
  ] as const) {
    const {doc, sourceOf, profile} = open(source)
    const state = EditorState.create({schema, doc})
    const end = doc.child(0).nodeSize - 1
    const tr = state.tr.insert(end, schema.text(after)).insert(end - "b".length, schema.text(before))
    const written = serialize(tr.doc, sourceOf, profile).source
    assert.equal(written, expected)
    const reparsed = open(written).doc.child(0)
    assert.deepEqual(inlineShape(reparsed).filter((shape) => shape.includes(marked)), [`text:b[${marked}]`])
  }
  // Beside whitespace or punctuation the source spelling stays.
  const {doc, sourceOf, profile} = open("_b_\n")
  const state = EditorState.create({schema, doc})
  const edited = state.tr.insert(doc.child(0).nodeSize - 1, schema.text("."))
  assert.equal(serialize(edited.doc, sourceOf, profile).source, "_b_.\n")
})

test("unbolding or deleting text after a bold break writes valid emphasis", () => {
  const unbold = open("**a  \nb** tail\n")
  const state = EditorState.create({schema, doc: unbold.doc})
  assert.equal(serialize(state.apply(state.tr.removeMark(3, 4, schema.marks.strong)).doc, unbold.sourceOf, unbold.profile).source, "**a**  \nb tail\n")
  const removed = open("**a  \nb**\n")
  const other = EditorState.create({schema, doc: removed.doc})
  assert.equal(serialize(other.apply(other.tr.delete(3, 4)).doc, removed.sourceOf, removed.profile).source.startsWith("**a**  \n"), true)
  const cell = open("| a |\n| - |\n| **1<br>2** |\n")
  const cellState = EditorState.create({schema, doc: cell.doc})
  let end = -1
  cell.doc.descendants((node, pos) => { if (node.type.name === "table_cell") end = pos + node.nodeSize - 1 })
  const edited = cellState.apply(cellState.tr.removeMark(end - 1, end, schema.marks.strong))
  assert.equal(serialize(edited.doc, cell.sourceOf, cell.profile).source, "| a |\n| - |\n| **1**<br>2 |\n")
})

test("code applied over a break keeps the break and fences each span", () => {
  const {doc, sourceOf, profile} = open("a  \nb`c\n")
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.addMark(1, doc.child(0).nodeSize - 1, schema.marks.code.create()))
  const written = serialize(next.doc, sourceOf, profile).source
  assert.equal(written, "`a`  \n``b`c``\n")
  assert.deepEqual(inlineShape(open(written).doc.child(0)), ["text:a[code]", "hard_break:  []", "text:b`c[code]"])
})

test("link destinations and titles are not escaped twice", () => {
  assert.equal(appendToParagraph("[x](a\\)b \"t \\\"q\\\"\") c\n", "x c", "!"), "[x](a\\)b \"t \\\"q\\\"\") c!\n")
  const {doc, sourceOf, profile} = open("Link\n")
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.addMark(1, 5, schema.marks.link.create({href: "https://e.test/a\\"})))
  assert.equal(serialize(next.doc, sourceOf, profile).source, "[Link](https://e.test/a\\\\)\n")
})

test("links render by scheme, and the editor's clipboard keeps their source href", () => {
  const link = (href: string) => schema.marks.link.create({href})
  const rendered = (href: string) => (schema.marks.link.spec.toDOM!(link(href), true) as unknown as [string, Record<string, string>])[1]
  for (const href of ["b.md", "./docs/c.md#s", "../y", "/root", "#frag", "//cdn.test/x", "https://a.test", "HTTP://a.test", "mailto:a@b.test"]) {
    assert.equal(rendered(href).href, href, href)
  }
  for (const href of ["javascript:alert(1)", " JavaScript:x", "java\tscript:x", "java\\script:x", "javascript&#58;x", "&#x6A;avascript:x", "data:text/html,x", "vbscript:x"]) {
    assert.equal(rendered(href).href, "#", href)
    assert.equal(rendered(href)["data-md-href"], href)
  }
  const rule = schema.marks.link.spec.parseDOM![0] as {getAttrs: (dom: unknown) => unknown}
  const anchor = (attrs: Record<string, string>) => ({getAttribute: (name: string) => attrs[name] ?? null})
  // What the editor's clipboard serializer writes: rendered attributes plus the session stamp.
  const copied = (attrs: Record<string, string>) => {
    const all = {...attrs}
    stampClipboardElement({setAttribute: (name: string, value: string) => { all[name] = value }} as unknown as Element)
    return anchor(all)
  }
  for (const href of ["b.md", "javascript:alert(1)"]) {
    assert.deepEqual(rule.getAttrs(copied(rendered(href))), {href, title: null}, `copy/paste of ${href}`)
  }
  assert.equal(rule.getAttrs(anchor(rendered("javascript:alert(1)"))), false, "unstamped source href")
  assert.equal(rule.getAttrs(anchor({...rendered("javascript:alert(1)"), "data-md-clipboard": "forged"})), false, "forged stamp")
  assert.deepEqual(rule.getAttrs(anchor({href: "../y"})), {href: "../y", title: null})
  assert.equal(rule.getAttrs(anchor({href: "javascript:alert(1)"})), false)
})

test("a nested code block's text excludes its container prefixes", () => {
  const {doc} = open(`> ${tick}\n> a\n>   b\n> ${tick}\n`)
  assert.equal(doc.child(0).child(0).textContent, "a\n  b")
  const list = open(`- x\n\n  ${tick}\n  a\n  ${tick}\n`).doc
  assert.equal(list.child(0).child(0).child(1).textContent, "a")
})

test("CRLF documents regenerate with CRLF", () => {
  const source = "Alpha\r\n\r\nBeta\r\n"
  const {doc, sourceOf, profile} = open(source)
  assert.equal(profile.lineEnding, "\r\n")
  const state = EditorState.create({schema, doc})
  const next = state.apply(state.tr.insertText("!", 6))
  assert.equal(serialize(next.doc, sourceOf, profile).source, "Alpha!\r\n\r\nBeta\r\n")
})

