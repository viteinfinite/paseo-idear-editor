import assert from "node:assert/strict"
import test from "node:test"
import {closeHistory, history, redo, undo} from "prosemirror-history"
import {EditorState, type Transaction} from "prosemirror-state"
import {CellSelection, tableEditing, tableNodeTypes} from "prosemirror-tables"
import {isMap, isScalar, parseDocument} from "yaml"
import {BlockActions} from "../src/editor/block-actions.js"
import {toggleInlineMark} from "../src/editor/commands.js"
import {frontmatterEditing, frontmatterNotice} from "../src/editor/frontmatter/editing.js"
import {assertFrontmatterCanSave, frontmatterError, inspectFrontmatter, isFrontmatter} from "../src/editor/frontmatter/source.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {serialize} from "../src/editor/serialize.js"
import {caretInCell, cellPos, tableAt} from "../src/editor/table/cells.js"
import {exitTable, tab, tableKeymap} from "../src/editor/table/keymap.js"
import {gfmTableShape} from "../src/editor/table/normalize.js"
import {addColumnAt, addRowAt, deleteColumnAt, deleteRowAt, moveColumnAt, moveRowAt, setColumnAlign, structuralHistoryBoundary} from "../src/editor/table/structure.js"

function editor(source: string) {
  const parsed = parseMarkdown(source)
  let state = EditorState.create({doc: parsed.doc, plugins: [history(), frontmatterEditing(), structuralHistoryBoundary(), gfmTableShape(), tableEditing({allowTableNodeSelection: true})]})
  const dispatch = (tr: Transaction) => {state = state.applyTransaction(tr).state}
  return {
    get state() {return state}, dispatch,
    get source() {return serialize(state.doc, parsed.sourceOf, parsed.profile).source},
    table: () => tableAt(state.doc, 0)!,
    replace(row: number, col: number, text: string) {
      const pos = cellPos(tableAt(state.doc, 0)!, row, col)
      const cell = state.doc.nodeAt(pos)!
      dispatch(state.tr.insertText(text, pos + 1, pos + cell.nodeSize - 1))
    },
    select(row: number, col: number) {dispatch(state.tr.setSelection(caretInCell(state.doc, cellPos(tableAt(state.doc, 0)!, row, col))))},
  }
}

function pressGridKey(e: ReturnType<typeof editor>, key: string): void {
  const view = {get state() {return e.state}, dispatch: e.dispatch}
  const event = {key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false}
  const handled = [frontmatterEditing(), tableKeymap()].some(plugin => plugin.props.handleKeyDown?.call(plugin,
    view as unknown as import("prosemirror-view").EditorView, event as KeyboardEvent))
  assert.ok(handled, `${key} must not reach a fallback deletion handler`)
}

const types = [
  "hello", '"42"', "'true'", '""', "!!str 42", "42", "-7", "0xFF", "0o17", "999999999999999999999999999999999999",
  "1.5", "2e3", "-0.0", ".inf", "-.inf", ".nan", "true", "False", "TRUE", "null", "~", "", "[]", "{}",
  "[a, 1, null, {x: true}]", "{name: Ada, count: 2}", "\n  - a\n  - {nested: [1, null]}\n", "\n  child:\n    value: 2\n",
  "|-\n  text\n", ">2+\n  first\n  second\n\n", "!!timestamp 2026-10-09", "!!binary SGVsbG8=", "!custom literal", "2026-10-09", "yes", "on",
]

test("all core types, nested values, tags and scalar styles are literal YAML and round-trip", () => {
  for (const value of types) {
    const ending = value.endsWith("\n") ? "" : "\n"
    const source = `---\nproperty: ${value}${ending}---\n\n**Body**\n`
    const e = editor(source)
    assert.ok(isFrontmatter(e.state.doc.firstChild), value)
    assert.equal(e.source, source, value)
    assert.equal(e.table().node.child(1).child(1).textContent, value, value)
    e.replace(1, 0, "renamed")
    assert.equal(e.source, source.replace("property:", "renamed:"), value)
    assert.equal(frontmatterError(e.table().node), null, value)
  }
})

test("Backspace clears editable YAML cells even with a header-origin selection, retaining headers and exact undo", () => {
  const source = "\uFEFF---\r\na: 1 # keep\r\nb: [2, 3]\n---\r\nBody\n"
  const e = editor(source)
  e.dispatch(e.state.tr.setSelection(CellSelection.create(e.state.doc, cellPos(e.table(), 2, 1), cellPos(e.table(), 0, 1))))
  pressGridKey(e, "Backspace")
  assert.deepEqual(e.table().node.firstChild!.content.content.map(cell => cell.textContent), ["Key", "Value"])
  assert.equal(e.table().node.child(1).child(0).textContent, "a")
  assert.equal(e.table().node.child(1).child(1).textContent, "")
  assert.equal(e.table().node.child(2).child(1).textContent, "")
  assert.equal(frontmatterError(e.table().node), null)
  undo(e.state, e.dispatch)
  assert.equal(e.source, source)
  e.dispatch(e.state.tr.setSelection(CellSelection.create(e.state.doc, cellPos(e.table(), 2, 1), cellPos(e.table(), 0, 0))))
  pressGridKey(e, "Backspace")
  assert.deepEqual(e.table().node.firstChild!.content.content.map(cell => cell.textContent), ["Key", "Value"])
  assert.equal(e.table().node.child(1).child(0).textContent, "")
  assert.ok(frontmatterError(e.table().node), "empty keys can remain an invalid draft")
  undo(e.state, e.dispatch)
  assert.equal(e.source, source)
})

test("Delete validates selected property rows atomically, consumes rejected alias removal, and preserves header and undo", () => {
  const source = "---\nbase: &base {x: 1}\ncopy: *base\nkeep: 3\n---\nBody\n"
  const e = editor(source)
  e.dispatch(e.state.tr.setSelection(CellSelection.create(e.state.doc, cellPos(e.table(), 1, 1))))
  pressGridKey(e, "Delete")
  assert.equal(e.source, source)
  assert.match(frontmatterNotice.getState(e.state)!, /Alias/u)
  e.dispatch(e.state.tr.setSelection(CellSelection.create(e.state.doc, cellPos(e.table(), 2, 1), cellPos(e.table(), 1, 1))))
  pressGridKey(e, "Delete")
  assert.equal(e.source, "---\nkeep: 3\n---\nBody\n")
  assert.equal(frontmatterError(e.table().node), null)
  undo(e.state, e.dispatch)
  assert.equal(e.source, source)
  e.dispatch(e.state.tr.setSelection(CellSelection.create(e.state.doc, cellPos(e.table(), 0, 0), cellPos(e.table(), 0, 1))))
  pressGridKey(e, "Delete")
  assert.equal(e.source, source)
})

test("editing values supports transitions among all types without changing other properties", () => {
  for (const value of types) {
    const e = editor("---\nproperty: old # Comment\nkeep: 0xF # untouched\n---\n\nBody\n")
    e.replace(1, 1, value)
    assert.equal(frontmatterError(e.table().node), null, value)
    assert.ok(e.source.endsWith("keep: 0xF # untouched\n---\n\nBody\n"), value)
    const reopened = parseMarkdown(e.source)
    assert.ok(isFrontmatter(reopened.doc.firstChild), value)
    assert.ok(e.source.includes("# Comment"), value)
  }
})

test("null/comment and multiline-to-inline transitions retain separators and types", () => {
  for (const first of ["a: # Comment\n", "a:\n", "a:\n  x: 1\n", "a: |+\n  hello\n\n"]) {
    const e = editor(`---\n${first}b: 2\n---\nBody\n`)
    e.replace(1, 1, "null")
    assert.equal(e.source, `---\na: null${first.includes("Comment") ? " # Comment" : ""}\nb: 2\n---\nBody\n`)
    assert.equal(frontmatterError(e.table().node), null)
  }
})

test("multiline quoted/flow values keep old comments outside the value", () => {
  for (const value of ['"hello\n  world"', "'hello\n  world'", "[one,\n  two]", "hello\n  world"]) {
    const e = editor("---\na: old # Comment\n---\n")
    e.replace(1, 1, value)
    assert.equal(e.source, `---\na: ${value} # Comment\n---\n`)
    assert.equal(frontmatterError(e.table().node), null)
    if (!value.startsWith("[")) {
      const document = parseDocument(e.source.split("---\n")[1])
      assert.ok(isMap(document.contents))
      const scalar = document.contents.items[0].value
      assert.ok(isScalar(scalar))
      assert.equal(scalar.value, "hello world")
    }
  }
})

test("tagged/anchored block strings preserve former inline comments on the header", () => {
  for (const value of ["&base |-\n  hello", "!!str |-\n  hello", "!tag &base >-\n  hello"]) {
    const e = editor("---\na: old # Comment\n---\n")
    e.replace(1, 1, value)
    assert.equal(e.source, `---\na: ${value.replace("\n", " # Comment\n")}\n---\n`)
    assert.equal(frontmatterError(e.table().node), null)
  }
})

test("indented root mappings preserve their indentation through edits, moves and additions", () => {
  const source = "---\n  a: 1\n  b: 2\n---\n"
  const e = editor(source)
  e.replace(1, 1, "null")
  assert.equal(e.source, source.replace("a: 1", "a: null"))
  assert.equal(moveRowAt(0, 2, 1)(e.state, e.dispatch), true)
  assert.equal(e.source, "---\n  b: 2\n  a: null\n---\n")
  assert.equal(addRowAt(0, 3)(e.state, e.dispatch), true)
  e.replace(3, 0, "c")
  assert.equal(e.source, "---\n  b: 2\n  a: null\n  c: \n---\n")
  assert.equal(frontmatterError(e.table().node), null)
})

test("BOM, alternate closer, adjacency, comments and mixed endings survive cell edits and undo", () => {
  const source = "\uFEFF---\r\n# intro\ntitle: 'Old' # inline\r\ncount: 0xF\nsummary: |+\r\n  hello\n\r\n# final\n...\r\n\r\n\r\nBody __bold__\n"
  const e = editor(source)
  e.replace(1, 1, '"New"')
  assert.equal(e.source, source.replace("'Old'", '"New"'))
  undo(e.state, e.dispatch)
  assert.equal(e.source, source)
  redo(e.state, e.dispatch)
  assert.equal(e.source, source.replace("'Old'", '"New"'))
  e.dispatch(closeHistory(e.state.tr))
  e.dispatch(e.state.tr.insertText("!", e.state.doc.content.size - 1))
  assert.match(e.source, /Body __bold!__\r?\n$/u)
  assert.ok(e.source.includes("...\r\n\r\n\r\n"))
})

test("flow root cell edits and property moves retain values and comments", () => {
  const source = "---\n{ a: !!str 42, # middle\n  b: [1, {x: true}], c: null, } # suffix\n---\n\nBody\n"
  const e = editor(source)
  assert.equal(e.source, source)
  e.replace(2, 1, "[2, {x: false}]")
  assert.equal(e.source, source.replace("[1, {x: true}]", "[2, {x: false}]"))
  assert.equal(moveRowAt(0, 3, 1)(e.state, e.dispatch), true)
  assert.equal(frontmatterError(e.table().node), null)
  assert.ok(e.source.includes("!!str 42"))
  assert.ok(e.source.includes("# middle"))
  assert.ok(e.source.includes("# suffix"))
  undo(e.state, e.dispatch)
  assert.equal(e.source, source.replace("[1, {x: true}]", "[2, {x: false}]"))
})

test("flow mapping valueless properties retain shorthand null syntax until edited", () => {
  const source = "---\n{a # note\n, b,}\n---\nBody\n"
  const e = editor(source)
  assert.ok(isFrontmatter(e.state.doc.firstChild))
  assert.equal(e.table().node.child(1).child(1).textContent, "")
  assert.equal(e.source, source)
  e.replace(1, 1, "null")
  assert.equal(e.source, source.replace("a # note", "a: null # note"))
  assert.equal(frontmatterError(e.table().node), null)
  e.replace(2, 0, "renamed")
  assert.ok(e.source.includes(", renamed,"))
  assert.equal(frontmatterError(e.table().node), null)
})

test("explicit block mapping keys can omit null values and add a value without losing key comments", () => {
  const source = "---\n? a # key comment\n? b\n---\n"
  const e = editor(source)
  assert.equal(e.source, source)
  assert.ok(isFrontmatter(e.state.doc.firstChild))
  e.replace(1, 1, "null")
  assert.equal(e.source, "---\n? a # key comment\n: null\n? b\n---\n")
  assert.equal(frontmatterError(e.table().node), null)
})

test("editing multiline text retains every original newline spelling in the edited value", () => {
  const source = "\uFEFF---\r\na: |-\n  first\r\n  second\n...\r\n\r\nBody\n"
  const e = editor(source)
  e.replace(1, 1, "|-\n  first!\n  second\n")
  assert.equal(e.source, source.replace("first", "first!"))
})

test("editing explicit multiline scalar keys retains their original newline spellings", () => {
  const source = '---\r\n? "foo\r\n  bar"\n: 1\r\n---\r\n'
  const e = editor(source)
  e.replace(1, 0, '"Foo\n  bar"')
  assert.equal(e.source, source.replace("foo", "Foo"))
  assert.equal(frontmatterError(e.table().node), null)
})

test("empty block and flow mappings support addition, last-property deletion, and exact undo", () => {
  for (const source of ["---\n---\n", "---\n{}\n---\n", "---\n{a: 1,}\n---\n"]) {
    const e = editor(source)
    if (e.table().node.childCount > 1) assert.equal(deleteRowAt(0, 1)(e.state, e.dispatch), true)
    assert.equal(frontmatterError(e.table().node), null)
    assert.equal(addRowAt(0, 1)(e.state, e.dispatch), true)
    assert.match(frontmatterError(e.table().node)!, /Enter a key/u)
    e.replace(1, 0, "null")
    e.replace(1, 1, '""')
    assert.equal(frontmatterError(e.table().node), null)
    assert.equal(deleteRowAt(0, 1)(e.state, e.dispatch), true)
    assert.equal(frontmatterError(e.table().node), null)
    undo(e.state, e.dispatch)
    assert.equal(e.table().node.child(1).child(1).textContent, '""')
  }
})

test("deleting the final property preserves root tags and anchors as an empty mapping", () => {
  for (const property of ["!!map", "!custom", "&base"]) {
    const source = `---\n${property}\na: 1\n---\nBody\n`
    const e = editor(source)
    assert.equal(deleteRowAt(0, 1)(e.state, e.dispatch), true)
    assert.equal(e.source, `---\n${property}\n{}\n---\nBody\n`)
    assert.equal(frontmatterError(e.table().node), null)
    undo(e.state, e.dispatch)
    assert.equal(e.source, source)
  }
})

test("invalid YAML is a visible source draft, undoable, and rejected only at the save boundary", () => {
  const e = editor("---\na: []\n---\nBody\n")
  e.replace(1, 1, "[")
  assert.equal(e.table().node.child(1).child(1).textContent, "[")
  assert.match(e.source, /a: \[/u)
  assert.throws(() => assertFrontmatterCanSave(e.state.doc), /Frontmatter is not ready/u)
  e.replace(1, 1, "[1, null]")
  assert.doesNotThrow(() => assertFrontmatterCanSave(e.state.doc))
  undo(e.state, e.dispatch)
  assert.equal(e.source, "---\na: []\n---\nBody\n")
})

test("duplicates respect YAML scalar identity, large integers, NaN and custom tags", () => {
  for (const keys of [["1", "0x1"], ["1.0", "1e0"], [".nan", ".NaN"], ["999999999999999999999", "999999999999999999999"], ["true", "TRUE"], ["null", "~"]]) {
    const e = editor(`---\n${keys[0]}: a\nother: b\n---\n`)
    e.replace(2, 0, keys[1])
    assert.match(frontmatterError(e.table().node)!, /unique/u, String(keys))
  }
  for (const keys of [["1", '"1"'], ["1", "1.0"], ["!foo x", "!bar x"], ["!!str x", "!foo x"], ["9007199254740992.0", "9007199254740993.0"], ["1e400", "2e400"], ["1.00000000000000001", "1.0"]]) {
    const inspected = inspectFrontmatter(`---\n${keys[0]}: a\n${keys[1]}: b\n---\n`)
    assert.ok(inspected.source, `${keys}: ${inspected.error}`)
  }
})

test("anchors/aliases are never expanded and structural operations cannot break references", () => {
  const source = "---\na: &base {nested: [1, 2]}\nb: *base\nc: !custom value\n---\nBody\n"
  const e = editor(source)
  assert.equal(e.table().node.child(1).child(1).textContent, "&base {nested: [1, 2]}")
  assert.equal(e.table().node.child(2).child(1).textContent, "*base")
  assert.equal(deleteRowAt(0, 1)(e.state, e.dispatch), false)
  assert.equal(moveRowAt(0, 2, 1)(e.state, e.dispatch), false)
  assert.equal(e.source, source)
  e.replace(2, 1, "*missing")
  assert.match(frontmatterError(e.table().node)!, /anchor/u)
  assert.throws(() => assertFrontmatterCanSave(e.state.doc), /anchor/u)
})

test("unsupported frontmatter retains full source and allows independent body edits", () => {
  for (const raw of ["---\na: [\n---\n", "---\n[1, 2]\n---\n", "---\n? [a, b]\n: x\n---\n", "---\na: 1\na: 2\n---\n", "+++\na = 1\n+++\n", "---\na: *missing\n---\n"]) {
    const source = raw + "\nBody\n"
    const e = editor(source)
    assert.equal(e.state.doc.firstChild?.type.name, "source_atom")
    assert.ok(e.state.doc.firstChild?.attrs.error)
    e.dispatch(e.state.tr.insertText("!", e.state.doc.content.size - 1))
    assert.equal(e.source, source.replace("Body", "Body!"))
    assert.doesNotThrow(() => assertFrontmatterCanSave(e.state.doc))
  }
  const incomplete = editor("\uFEFF---\na: unfinished")
  assert.equal(incomplete.source, "\uFEFF---\na: unfinished")
})

test("grid drafts cannot add delimiters, extra properties or collection keys", () => {
  for (const value of ["1\nb: 2", '"hello\n---\nworld"', "\n---\nbody"] ) {
    const e = editor("---\na: 1\n---\n")
    e.replace(1, 1, value)
    assert.ok(frontmatterError(e.table().node), value)
  }
  const e = editor("---\na: 1\n---\n")
  e.replace(1, 0, "[a, b]")
  assert.match(frontmatterError(e.table().node)!, /scalar/u)
})

test("header, columns, Markdown marks, duplication and nesting remain protected", () => {
  const e = editor("---\na: 1\nb: 2\n---\nBody\n")
  e.replace(0, 0, "Changed")
  assert.equal(e.table().node.child(0).child(0).textContent, "Key")
  for (const command of [addColumnAt(0, 2), deleteColumnAt(0, 0), moveColumnAt(0, 0, 1), setColumnAlign(0, 0, "right")]) assert.equal(command(e.state, e.dispatch), false)
  e.select(1, 1)
  assert.equal(toggleInlineMark(schema.marks.strong)(e.state, e.dispatch), false)
  const before = e.source
  e.dispatch(e.state.tr.insert(e.state.doc.content.size, e.table().node))
  assert.equal(e.source, before)
  e.dispatch(e.state.tr.replaceWith(0, e.table().node.nodeSize, schema.nodes.blockquote.create(null, e.table().node)))
  assert.equal(e.source, before)
  const blocks = new BlockActions(() => e.state, e.dispatch)
  const targets = blocks.targets()
  assert.equal(targets[0].actionable, false)
  assert.equal(blocks.canDelete(targets[0].id), false)
  assert.equal(blocks.canMove(targets[1].id, {parentId: "document", beforeId: targets[0].id}), false)
})

test("table navigation cannot insert body text before metadata and empty property rows undo normally", () => {
  const source = "---\na: 1\n---\nBody\n"
  const e = editor(source)
  e.select(1, 0)
  assert.equal(tab(-1)(e.state, e.dispatch), true)
  assert.equal(e.state.selection.$head.parent.textContent, "a")
  assert.equal(exitTable(-1)(e.state, e.dispatch), true)
  assert.equal(e.source, source)
  e.select(1, 1)
  assert.equal(tab(1)(e.state, e.dispatch), true)
  assert.equal(e.table().node.childCount, 3)
  undo(e.state, e.dispatch)
  assert.equal(e.source, source)
})

test("rectangular selections remain native ProseMirror cell selections", () => {
  const e = editor("---\na: 1\nb: 2\n---\n")
  const table = e.table()
  e.dispatch(e.state.tr.setSelection(new CellSelection(e.state.doc.resolve(cellPos(table, 1, 0)), e.state.doc.resolve(cellPos(table, 2, 1)))))
  assert.ok(e.state.selection instanceof CellSelection)
  assert.equal(e.state.selection.content().content.firstChild?.type.name, "table_row")
  assert.equal(tableNodeTypes(schema).cell, schema.nodes.table_cell)
  assert.equal(tableNodeTypes(schema).header_cell, schema.nodes.table_header)
})
