import assert from "node:assert/strict"
import test from "node:test"
import {exitCode, splitBlock} from "prosemirror-commands"
import {history, redo, undo} from "prosemirror-history"
import {EditorState, TextSelection} from "prosemirror-state"
import {BlockActions} from "../src/editor/block-actions.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {serialize} from "../src/editor/serialize.js"
import {exitCodeBlock, trailingParagraphPlugin} from "../src/editor/trailing-paragraph.js"
import {fileDatabaseViewPlugin} from "../src/plugins/file-database-view.js"

const tick = "`".repeat(3)

/** Documents whose final block holds no caret the user can move below. */
const TRAPPED: Record<string, string> = {
  code: `${tick}ts\nconst x = 1\n${tick}\n`,
  codeNoNewline: `${tick}ts\nconst x = 1\n${tick}`,
  codeExtraBlankLines: `Intro\n\n${tick}\nbody\n${tick}\n\n\n`,
  table: "|  A | B   |\n| --- | --- |\n| 1   | 2   |\n",
  tableNoNewline: "| A |\n| - |\n| 1 |",
  thematic: "Intro\n\n***\n",
  thematicNoNewline: "Intro\n\n---",
  plugin: `${tick}md-plugin file-db-view.v1\n{"database": "./content", "view": "list"}\n${tick}\n`,
  frontmatterOnly: "---\ntitle: Doc\n---\n",
}

function editor(source: string) {
  const parsed = parseMarkdown(source, {plugins: [fileDatabaseViewPlugin]})
  let state = EditorState.create({schema, doc: parsed.doc, plugins: [history(), trailingParagraphPlugin()]})
  const dispatch = (transaction: typeof state.tr) => {state = state.apply(transaction)}
  return {
    parsed,
    dispatch,
    get state() {return state},
    get source() {return serialize(state.doc, parsed.sourceOf, parsed.profile).source},
    /** Types into the final top-level paragraph. */
    typeAtEnd(text: string) {dispatch(state.tr.insertText(text, state.doc.content.size - 1))},
  }
}

test("a document ending in a trapping block opens with an empty paragraph and unchanged bytes", () => {
  for (const [name, source] of Object.entries(TRAPPED)) {
    const {doc, sourceOf, profile} = parseMarkdown(source, {plugins: [fileDatabaseViewPlugin]})
    const last = doc.lastChild!
    assert.equal(last.type, schema.nodes.paragraph, `${name} has no trailing paragraph`)
    assert.equal(last.childCount, 0, `${name} trailing paragraph is not empty`)
    const {source: written, dirty} = serialize(doc, sourceOf, profile)
    // The browser's unsaved state is `serialized !== persisted`, so equal bytes mean a clean open.
    assert.equal(written, source, `${name} changed on open`)
    assert.deepEqual(dirty, [], `${name} regenerated blocks on open`)
  }
})

test("documents that already end somewhere typeable get no extra paragraph", () => {
  for (const source of ["Alpha\n", "# Title", "- one\n- two\n", "> quoted\n", `${tick}\nunclosed fence\n`, ""]) {
    const {doc} = parseMarkdown(source)
    assert.equal(doc.childCount, 1, JSON.stringify(source))
  }
})

test("text typed into the trailing paragraph becomes a new block after the trap", () => {
  const cases: [string, string][] = [
    [`${tick}ts\nconst x = 1\n${tick}\n`, `${tick}ts\nconst x = 1\n${tick}\n\nAfter\n`],
    [`${tick}ts\nconst x = 1\n${tick}`, `${tick}ts\nconst x = 1\n${tick}\n\nAfter`],
    ["| A |\n| - |\n| 1 |\n", "| A |\n| - |\n| 1 |\n\nAfter\n"],
    ["Intro\n\n***\n", "Intro\n\n***\n\nAfter\n"],
  ]
  for (const [source, expected] of cases) {
    const e = editor(source)
    e.typeAtEnd("After")
    assert.equal(e.source, expected)
    const reopened = parseMarkdown(e.source)
    assert.equal(reopened.doc.lastChild?.textContent, "After")
  }
})

test("emptying the trailing paragraph again restores the original bytes", () => {
  const source = `${tick}\nbody\n${tick}\n`
  const e = editor(source)
  e.typeAtEnd("x")
  const end = e.state.doc.content.size - 1
  e.dispatch(e.state.tr.delete(end - 1, end))
  assert.equal(e.source, source)
})

test("an edit that leaves a trap last appends a paragraph that undoes with it", () => {
  const e = editor("Alpha\n")
  e.dispatch(e.state.tr.insert(e.state.doc.content.size, schema.nodes.horizontal_rule.create()))
  assert.deepEqual(e.state.doc.content.content.map((node) => node.type.name), ["paragraph", "horizontal_rule", "paragraph"])
  assert.equal(e.source, "Alpha\n\n---\n")
  assert.equal(undo(e.state, e.dispatch), true)
  assert.equal(e.state.doc.childCount, 1)
  assert.equal(e.source, "Alpha\n")
})

test("deleting the trailing paragraph brings it straight back", () => {
  const source = `Intro\n\n${tick}\nbody\n${tick}\n`
  const e = editor(source)
  const size = e.state.doc.content.size
  e.dispatch(e.state.tr.delete(size - 2, size))
  assert.equal(e.state.doc.lastChild?.type, schema.nodes.paragraph)
  assert.equal(e.state.doc.childCount, 3)
  assert.equal(e.source, source)
})

test("converting the last paragraph to a code block keeps a way out", () => {
  const e = editor("Alpha\n")
  e.dispatch(e.state.tr.setBlockType(1, 1, schema.nodes.code_block))
  assert.equal(e.state.doc.lastChild?.type, schema.nodes.paragraph)
  assert.equal(e.source, `${tick}\nAlpha\n${tick}\n`)
})

test("Mod-Enter out of a final code block moves into the trailing paragraph", () => {
  const source = `${tick}\nbody\n${tick}\n`
  const e = editor(source)
  e.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 3)))
  assert.equal(exitCodeBlock(e.state, e.dispatch), true)
  assert.equal(e.state.selection.$from.parent, e.state.doc.lastChild)
  assert.equal(e.state.doc.childCount, 2)
  assert.equal(e.source, source)
})

test("Mod-Enter out of an inner code block still creates a paragraph after it", () => {
  const e = editor(`${tick}\nbody\n${tick}\n\nAfter\n`)
  e.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 3)))
  assert.equal(exitCodeBlock(e.state, e.dispatch), true)
  assert.deepEqual(e.state.doc.content.content.map((node) => node.textContent), ["body", "", "After"])
  assert.equal(e.state.selection.$from.parent, e.state.doc.child(1))
})

test("an unclosed final fence accepts no block after it", () => {
  const source = `A\n\n${tick}\nunclosed\n`
  const e = editor(source)
  e.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 6)))
  const before = e.state.doc
  assert.equal(exitCodeBlock(e.state, e.dispatch), true, "Mod-Enter must not fall through to baseKeymap")
  assert.equal(e.state.doc, before)

  // Even if an empty paragraph got there, A cannot move below the fence.
  assert.equal(exitCode(e.state, e.dispatch), true)
  const actions = new BlockActions(() => e.state, e.dispatch)
  const a = actions.targets().find((entry) => e.state.doc.nodeAt(entry.position)?.textContent === "A")!
  assert.equal(actions.move(a.id, {parentId: "document", beforeId: null}), false)
  assert.equal(e.source, source)
})

test("the trailing paragraph is not an actionable block", () => {
  const e = editor(`Intro\n\n${tick}\nbody\n${tick}\n`)
  const actions = new BlockActions(() => e.state, e.dispatch)
  const last = actions.targets().find((entry) => entry.position === e.state.doc.content.size - 2)!
  assert.equal(last.actionable, false)
  assert.equal(actions.move(last.id, {parentId: "document", beforeId: actions.targets()[0].id}), false)
  assert.equal(actions.delete(last.id), false)
})

test("Enter at the end of a document adds no bytes until something is typed", () => {
  const e = editor("Alpha\n")
  e.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 6)))
  assert.equal(splitBlock(e.state, e.dispatch), true)
  assert.equal(splitBlock(e.state, e.dispatch), true)
  assert.equal(e.state.doc.childCount, 3)
  assert.equal(e.source, "Alpha\n")
})

test("redo restores the block together with its trailing paragraph", () => {
  const e = editor("Alpha\n")
  e.dispatch(e.state.tr.insert(e.state.doc.content.size, schema.nodes.horizontal_rule.create()))
  const inserted = e.state.doc
  assert.equal(undo(e.state, e.dispatch), true)
  assert.equal(redo(e.state, e.dispatch), true)
  assert.equal(e.state.doc.eq(inserted), true)
  assert.equal(e.source, "Alpha\n\n---\n")
})

test("text typed after a trap in a CRLF document uses CRLF", () => {
  const e = editor(`${tick}\r\nbody\r\n${tick}\r\n`)
  e.typeAtEnd("After")
  assert.equal(e.source, `${tick}\r\nbody\r\n${tick}\r\n\r\nAfter\r\n`)
})

test("moving a block to the end places it before the trailing paragraph", () => {
  const e = editor(`Move me\n\n${tick}\nbody\n${tick}\n`)
  const actions = new BlockActions(() => e.state, e.dispatch)
  const target = actions.targets().find((entry) => e.state.doc.nodeAt(entry.position)?.textContent === "Move me")!
  assert.equal(actions.move(target.id, {parentId: "document", beforeId: null}), true)
  assert.equal(e.source, `${tick}\nbody\n${tick}\n\nMove me\n`)
})
