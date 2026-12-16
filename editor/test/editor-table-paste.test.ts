import assert from "node:assert/strict"
import test from "node:test"
import {history, undo, undoDepth} from "prosemirror-history"
import {Fragment, Slice, type Node as ProseMirrorNode} from "prosemirror-model"
import {EditorState, TextSelection, type Transaction} from "prosemirror-state"
import {CellSelection, handlePaste, tableEditing} from "prosemirror-tables"
import type {EditorView} from "prosemirror-view"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {serialize} from "../src/editor/serialize.js"
import {caretInCell, cellPos, tableAt, type TableAt} from "../src/editor/table/cells.js"
import {gfmTableShape} from "../src/editor/table/normalize.js"
import {cellPaste, cellSafePaste, dropIntoCell, isCellSlice, pasteIntoTable} from "../src/editor/table/paste.js"
import {addRowAt, structuralHistoryBoundary} from "../src/editor/table/structure.js"

const SOURCE = "p\n\n| r0c0 | r0c1 | r0c2 |\n| --- | :-: | --: |\n| r1c0 | r1c1 | r1c2 |\n| r2c0 | r2c1 | r2c2 |\n\nafter\n"

function open(source = SOURCE) {
  const parsed = parseMarkdown(source)
  const state = EditorState.create({schema, doc: parsed.doc, plugins: [history(), gfmTableShape(), tableEditing({allowTableNodeSelection: true})]})
  return {state, source: (next: EditorState) => serialize(next.doc, parsed.sourceOf, parsed.profile).source}
}

function tables(state: EditorState): TableAt[] {
  const found: TableAt[] = []
  state.doc.descendants((node, pos) => {
    if (node.type.name === "table") found.push(tableAt(state.doc, pos)!)
    return true
  })
  return found
}

const tableOf = (state: EditorState) => tables(state)[0]

function inCell(state: EditorState, row: number, col: number): EditorState {
  return state.apply(state.tr.setSelection(caretInCell(state.doc, cellPos(tableOf(state), row, col), "end")))
}

/** What the view does on paste: transformPasted, then plugin handlers, then replaceSelection. */
function paste(state: EditorState, slice: Slice): EditorState {
  let next: EditorState | null = null
  const view = {state, dispatch: (tr: Transaction) => { next = state.applyTransaction(tr).state }} as unknown as EditorView
  const event = null as unknown as ClipboardEvent
  if (pasteIntoTable(view, event, slice) || handlePaste(view, event, slice)) return next ?? state
  return state.applyTransaction(state.tr.replaceSelection(slice)).state
}

const p = (...content: ProseMirrorNode[]) => schema.nodes.paragraph.create(null, content)
const text = (value: string, marks = [] as ReturnType<typeof schema.marks.strong.create>[]) => schema.text(value, marks)

/** Lines of `after` that differ from `before` (same line count assumed). */
function changedLines(before: string, after: string): string[] {
  const old = before.split("\n")
  return after.split("\n").filter((line, index) => line !== old[index])
}

test("multi-line plain text pasted into a cell becomes <br>-joined inline content", () => {
  const {state, source} = open()
  // What prosemirror-view builds from "one\ntwo" on the clipboard.
  const next = paste(inCell(state, 1, 1), new Slice(Fragment.from([p(text("one")), p(text("two"))]), 1, 1))
  assert.equal(tables(next).length, 1)
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| r1c0 | r1c1one<br>two | r1c2 |"])
})

test("pasted HTML paragraphs keep their marks and stay in the cell", () => {
  const {state, source} = open()
  const strong = schema.marks.strong.create()
  const next = paste(inCell(state, 1, 1), new Slice(Fragment.from([p(text("bold", [strong])), p(text("plain"))]), 0, 0))
  assert.equal(tables(next).length, 1)
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| r1c0 | r1c1**bold**<br>plain | r1c2 |"])
})

test("pasted lists and code blocks flatten to one line per text block", () => {
  const {state, source} = open()
  const list = schema.nodes.bullet_list.create(null, [
    schema.nodes.list_item.create(null, p(text("a"))),
    schema.nodes.list_item.create(null, p(text("b"))),
  ])
  const code = schema.nodes.code_block.create(null, text("x\ny"))
  const next = paste(inCell(state, 2, 0), new Slice(Fragment.from([list, code]), 0, 0))
  assert.equal(tables(next).length, 1)
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| r2c0a<br>b<br>x<br>y | r2c1 | r2c2 |"])
})

test("inline slices and pastes outside tables are untouched", () => {
  const {state} = open()
  const inline = new Slice(Fragment.from(text("x")), 0, 0)
  assert.equal(cellSafePaste(inCell(state, 1, 1), inline), inline)
  const blocks = new Slice(Fragment.from([p(text("a")), p(text("b"))]), 1, 1)
  assert.equal(cellSafePaste(state, blocks), blocks)
})

test("a paste over a cell selection fills the cells with flattened content", () => {
  const {state, source} = open()
  const table = tableOf(state)
  const selected = state.apply(state.tr.setSelection(CellSelection.create(state.doc, cellPos(table, 1, 0), cellPos(table, 1, 1))))
  const next = paste(selected, new Slice(Fragment.from([p(text("one")), p(text("two"))]), 1, 1))
  assert.equal(tables(next).length, 1)
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| one<br>two | one<br>two | r1c2 |"])
})

test("copied cells pasted over cells use prosemirror-tables' cell paste", () => {
  const {state, source} = open()
  const row = tableOf(state).node.child(2)
  const cells = new Slice(Fragment.from(row), 1, 1)
  assert.ok(isCellSlice(cells))
  assert.ok(isCellSlice(new Slice(Fragment.from(tableOf(state).node), 0, 0)))
  assert.ok(!isCellSlice(new Slice(Fragment.from([p(text("a")), p(text("b"))]), 1, 1)))
  assert.equal(cellSafePaste(inCell(state, 1, 1), cells), cells)
  const next = paste(inCell(state, 1, 0), cells)
  assert.equal(tables(next).length, 1)
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| r2c0 | r2c1 | r2c2 |"])
})

test("a drop on the boundary between two cells lands in the next cell and selects the dropped range", () => {
  const {state, source} = open()
  const boundary = cellPos(tableOf(state), 1, 1) // between r1c0 and r1c1, inside the row
  const slice = new Slice(Fragment.from([p(text("one")), p(text("two"))]), 0, 0)
  const next = state.apply(dropIntoCell(state, slice, boundary, false)!)
  assert.equal(tables(next).length, 1)
  assert.equal(next.doc.nodeAt(cellPos(tableOf(next), 1, 1))!.textContent, "one\ntwor1c1")
  assert.equal(next.selection.from, boundary + 1)
  assert.equal(next.doc.textBetween(next.selection.from, next.selection.to, undefined, "\n"), "one\ntwo")
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| r1c0 | one<br>twor1c1 | r1c2 |"])
})

test("a moved drop into a cell removes the dragged text", () => {
  const {state, source} = open()
  const from = state.doc.content.size - "after".length - 1
  const dragged = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, from + 5)))
  const slice = dragged.selection.content()
  const next = dragged.apply(dropIntoCell(dragged, slice, cellPos(tableOf(dragged), 2, 2) + 1, true)!)
  assert.match(source(next), /\| r2c0 \| r2c1 \| afterr2c2 \|\n/u)
  assert.doesNotMatch(source(next), /^after$/mu)
})

test("drops outside cells and cell drops onto cells use the default drop", () => {
  const {state} = open()
  const inline = new Slice(Fragment.from(text("x")), 0, 0)
  assert.equal(dropIntoCell(state, inline, 1, false), null)
  const row = new Slice(Fragment.from(tableOf(state).node.child(1)), 1, 1)
  assert.equal(dropIntoCell(state, row, cellPos(tableOf(state), 1, 1) + 1, false), null)
})

/** Cell types and alignments per row, e.g. `h:center`. */
function shape(table: TableAt): string[][] {
  const rows: string[][] = []
  table.node.forEach((row) => {
    const cells: string[] = []
    row.forEach((cell) => cells.push(`${cell.type === schema.nodes.table_header ? "h" : "c"}:${cell.attrs.align ?? "-"}`))
    rows.push(cells)
  })
  return rows
}

test("a pasted ragged HTML table with a header column becomes a rectangular GFM table", () => {
  const {state, source} = open("p\n")
  const {table, table_row: row, table_header: th, table_cell: td} = schema.nodes
  // What parseDOM yields for <table><tr><th>a</th><td align=right>b</td></tr><tr><th>c</th></tr></table>.
  const pasted = table.create(null, [
    row.create(null, [th.create(null, text("a")), td.create({align: "right"}, text("b"))]),
    row.create(null, [th.create(null, text("c"))]),
  ])
  const next = paste(state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2))), new Slice(Fragment.from(pasted), 0, 0))
  assert.deepEqual(shape(tableOf(next)), [["h:-", "h:right"], ["c:-", "c:right"]])
  assert.match(source(next), /\| a \| b \|\n\| --- \| --: \|\n\| c \| {2}\|\n/u)
})

test("header cells pasted into a body row become body cells with the column's alignment", () => {
  const {state} = open()
  const header = new Slice(Fragment.from(tableOf(state).node.child(0)), 1, 1)
  const next = paste(inCell(state, 2, 1), header)
  // A caret paste grows the table: the third cell adds a fourth column.
  assert.deepEqual(shape(tableOf(next)), [
    ["h:-", "h:center", "h:right", "h:-"], ["c:-", "c:center", "c:right", "c:-"], ["c:-", "c:center", "c:right", "c:-"],
  ])
  assert.equal(tableOf(next).node.child(2).textContent, "r2c0r0c0r0c1r0c2")
})

test("one copied cell inserts its contents at a caret and retains the destination alignment", () => {
  const {state, source} = open()
  const right = tableOf(state).node.child(1).child(2)
  const next = paste(inCell(state, 1, 0), new Slice(Fragment.from(schema.nodes.table_row.create(null, right)), 1, 1))
  assert.deepEqual(shape(tableOf(next))[1], ["c:-", "c:center", "c:right"])
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| r1c0r1c2 | r1c1 | r1c2 |"])
})

test("a single copied header retains marks, break and link spelling while replacing only selected text", () => {
  const source = "| **Head**<br>next [x](b.md) | Other |\n| --: | :-- |\n| prefixMIDDLEsuffix | target |\n"
  const opened = open(source)
  const table = tableOf(opened.state)
  const header = table.node.child(0).child(0)
  const copied = new Slice(Fragment.from(schema.nodes.table_row.create(null, header)), 1, 1)
  const pos = cellPos(table, 1, 0) + 1
  const selected = opened.state.apply(opened.state.tr.setSelection(TextSelection.create(opened.state.doc, pos + 6, pos + 12)))
  const next = paste(selected, copied)
  assert.equal(opened.source(next), source.replace("prefixMIDDLEsuffix", "prefix**Head**<br>next [x](b.md)suffix"))
  assert.equal(tableOf(next).node.child(1).child(0).type, schema.nodes.table_cell)
  assert.equal(tableOf(next).node.child(1).child(0).attrs.align, "right")
  let undone = next
  undo(next, tr => {undone = next.applyTransaction(tr).state})
  assert.equal(opened.source(undone), source)
})

test("one copied cell still replaces a whole target cell, while empty content is a caret no-op", () => {
  const {state, source} = open()
  const table = tableOf(state)
  const cell = table.node.child(2).child(2)
  const copied = new Slice(Fragment.from(schema.nodes.table_row.create(null, cell)), 1, 1)
  const selected = state.apply(state.tr.setSelection(CellSelection.create(state.doc, cellPos(table, 1, 0))))
  assert.deepEqual(changedLines(SOURCE, source(paste(selected, copied))), ["| r2c2 | r1c1 | r1c2 |"])
  const empty = new Slice(Fragment.from(schema.nodes.table_cell.create()), 0, 0)
  assert.equal(paste(inCell(state, 1, 0), empty).doc, state.doc)
})

test("single-cell slices unwrap table/row forms and convert literal YAML newlines into GFM hard breaks", () => {
  const {state, source} = open()
  const literal = schema.nodes.frontmatter_cell.create(null, schema.text("first\r\nsecond\nthird"))
  const row = schema.nodes.table_row.create(null, literal)
  for (const copied of [new Slice(Fragment.from(literal), 0, 0), new Slice(Fragment.from(row), 1, 1),
    new Slice(Fragment.from(schema.nodes.table.create(null, row)), 0, 0)]) {
    const next = paste(inCell(state, 1, 1), copied)
    assert.deepEqual(changedLines(SOURCE, source(next)), ["| r1c0 | r1c1first<br>second<br>third | r1c2 |"])
    assert.equal(tables(next).length, 1)
  }
})

const FOREIGN = "| x | y | z |\n| --: | --- | :-- |\n| 1 | 2 | 3 |\n"

test("cells pasted from a differently aligned table keep this table's alignments, header or body", () => {
  const foreign = tableOf(open(FOREIGN).state).node
  for (const [row, source] of [[0, 0], [0, 1], [2, 1]] as const) {
    const {state} = open()
    const cells = new Slice(Fragment.from(foreign.child(source)), 1, 1)
    const next = paste(inCell(state, row, 0), cells)
    assert.deepEqual(shape(tableOf(next)).map((cells) => cells.map((cell) => cell.slice(2))),
      [["-", "center", "right"], ["-", "center", "right"], ["-", "center", "right"]], `row ${row}`)
  }
})

test("drops are not flattened by the caret's cell", () => {
  // prosemirror-view runs `transformPasted` for drops as well, judged by the selection.
  assert.equal(cellPaste().props.transformPasted, undefined)
  const {state} = open()
  const blocks = new Slice(Fragment.from([p(text("a")), p(text("b"))]), 0, 0)
  const paragraph = state.doc.content.size - 3
  assert.equal(dropIntoCell(inCell(state, 1, 1), blocks, paragraph, false), null)
})

test("locked blocks pasted into a cell keep their source as plain text lines", () => {
  const {state, source} = open()
  const atom = schema.nodes.source_atom.create({kind: "html", raw: "<div>\nhi\n</div>"})
  const slice = new Slice(Fragment.from([p(text("a")), atom, schema.nodes.horizontal_rule.create()]), 0, 0)
  const next = paste(inCell(state, 1, 2), slice)
  assert.equal(tables(next).length, 1)
  assert.deepEqual(changedLines(SOURCE, source(next)), ["| r1c0 | r1c1 | r1c2a<br>\\<div\\><br>hi<br>\\</div\\> |"])
})

test("shape corrections join a structural edit's undo step", () => {
  const {state: parsed} = open()
  // A body cell off its column's alignment, as a pasted table could leave it.
  const skewed = parsed.apply(parsed.tr.setNodeAttribute(cellPos(tableOf(parsed), 1, 1), "align", "left"))
  const plugins = [history(), structuralHistoryBoundary(), gfmTableShape(), tableEditing({allowTableNodeSelection: true})]
  const state = EditorState.create({schema, doc: skewed.doc, plugins})
  let next = state
  addRowAt(tableOf(state).pos, 2)(state, (tr) => { next = state.applyTransaction(tr).state })
  assert.equal(undoDepth(next), 1)
  assert.equal(shape(tableOf(next))[1][1], "c:center")
  undo(next, (tr) => { next = next.applyTransaction(tr).state })
  assert.equal(tableOf(next).map.height, 3)
})

test("the shape normalizer leaves parsed tables untouched", () => {
  const {state} = open("| a | b |\n| :-: | - |\n| 1 |\n| 1 | 2 | 3 |\n\np\n")
  const next = state.applyTransaction(state.tr.insertText("x", state.doc.content.size - 1)).state
  assert.equal(tableOf(next).node, tableOf(state).node)
})
