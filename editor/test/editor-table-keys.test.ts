import assert from "node:assert/strict"
import test from "node:test"
import {history, undo, undoDepth} from "prosemirror-history"
import {EditorState, NodeSelection, TextSelection, type Command, type Plugin} from "prosemirror-state"
import {CellSelection, tableEditing} from "prosemirror-tables"
import type {EditorView} from "prosemirror-view"
import {listKeymap} from "../src/editor/commands.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {serialize} from "../src/editor/serialize.js"
import {caretInCell, cellPos, selectedCell, tableAt, type TableAt} from "../src/editor/table/cells.js"
import {arrow, cellSelectionArrow, emptyCellDelete, enter, enterTable, exitTable, extendCells, lineBreak,
  selectAdjacentTable, tab, tableKeymap, widenSelection} from "../src/editor/table/keymap.js"
import {addColumnAt, addRowAt, clearSelectedCells, deleteColumnAt, deleteRowAt, deleteSelectedRows, structuralHistoryBoundary} from "../src/editor/table/structure.js"

const plugins = () => [history(), structuralHistoryBoundary(), tableEditing({allowTableNodeSelection: true})]

/** Markdown for a paragraph, a table of `rows` (header first, text "r{row}c{col}"), and a paragraph. */
function tableSource(rows = 3, cols = 3, withParagraphAfter = true): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |\n`
  const aligns = [" --- ", " :-: ", " --: "]
  const lines = Array.from({length: rows}, (_, r) => line(Array.from({length: cols}, (_, c) => `r${r}c${c}`)))
  lines.splice(1, 0, `|${Array.from({length: cols}, (_, c) => aligns[c % 3]).join("|")}|\n`)
  return `p\n\n${lines.join("")}${withParagraphAfter ? "\nafter\n" : ""}`
}

function open(source: string) {
  const parsed = parseMarkdown(source)
  const state = EditorState.create({schema, doc: parsed.doc, plugins: plugins()})
  return {state, source: (next: EditorState) => serialize(next.doc, parsed.sourceOf, parsed.profile).source}
}

/** Without a paragraph after, the table ends the document (parse's trailing paragraph is dropped). */
function stateWithTable(rows = 3, cols = 3, withParagraphAfter = true): EditorState {
  const {state} = open(tableSource(rows, cols, withParagraphAfter))
  if (withParagraphAfter) return state
  const doc = schema.nodes.doc.create(null, [state.doc.child(0), state.doc.child(1)])
  return EditorState.create({schema, doc, plugins: plugins()})
}

/** The first table in the document. */
function tableOf(state: EditorState): TableAt {
  let found: TableAt | null = null
  state.doc.descendants((node, pos) => {
    if (!found && node.type.name === "table") found = tableAt(state.doc, pos)
    return !found
  })
  assert.ok(found, "no table")
  return found
}

const tablePos = 3

function inCell(state: EditorState, row: number, col: number, side: "start" | "end" = "end"): EditorState {
  return state.apply(state.tr.setSelection(caretInCell(state.doc, cellPos(tableOf(state), row, col), side)))
}

/** Runs a command as the editor does (appended transactions included); throws if it declines. */
function run(state: EditorState, command: Command): EditorState {
  let next: EditorState | null = null
  if (!command(state, (tr) => { next = state.applyTransaction(tr).state })) throw new Error("command declined")
  return next ?? state
}

/** Just enough EditorView for the arrow commands: they only ask about textblock edges. */
function press(state: EditorState, command: Command, atEdge = true): EditorState | null {
  let next: EditorState | null = null
  const view = {state, endOfTextblock: () => atEdge, coordsAtPos: () => ({left: 0}), nodeDOM: () => null} as unknown as EditorView
  const handled = command(state, (tr) => { next = state.applyTransaction(tr).state }, view)
  return handled ? next ?? state : null
}

/** Dispatches a key through keymap plugins in order, as the view does. */
function key(state: EditorState, keymaps: readonly Plugin[], name: string, shiftKey = false): EditorState {
  const view = {state, dispatch: (tr: import("prosemirror-state").Transaction) => { view.state = view.state.applyTransaction(tr).state }}
  const event = {key: name, shiftKey, altKey: false, ctrlKey: false, metaKey: false, preventDefault() {}}
  const handled = keymaps.some((plugin) => plugin.props.handleKeyDown?.call(plugin, view as unknown as EditorView, event as unknown as KeyboardEvent))
  assert.ok(handled, `${name} not handled`)
  return view.state
}

function grid(state: EditorState): string[][] {
  const rows: string[][] = []
  tableOf(state).node.forEach((row) => {
    const cells: string[] = []
    row.forEach((cell) => cells.push(cell.textContent))
    rows.push(cells)
  })
  return rows
}

function caret(state: EditorState): {row: number; col: number} | null {
  const cell = selectedCell(state)
  return cell && {row: cell.row, col: cell.col}
}

function selectCell(row: number, col: number): EditorState {
  const state = stateWithTable()
  return state.apply(state.tr.setSelection(new CellSelection(state.doc.resolve(cellPos(tableOf(state), row, col)))))
}

const lastCell = (rows = 3, cols = 3, after = true) => inCell(stateWithTable(rows, cols, after), rows - 1, cols - 1)

test("Tab and Shift-Tab move to the next and previous cell", () => {
  assert.deepEqual(caret(run(inCell(stateWithTable(), 0, 2), tab(1))), {row: 1, col: 0})
  assert.deepEqual(caret(run(inCell(stateWithTable(), 1, 0), tab(-1))), {row: 0, col: 2})
})

test("Tab in the last cell appends a row and enters its first cell", () => {
  const next = run(lastCell(), tab(1))
  assert.equal(tableOf(next).map.height, 4)
  assert.deepEqual(caret(next), {row: 3, col: 0})
})

test("Shift-Tab in the first cell is consumed and changes nothing", () => {
  const state = inCell(stateWithTable(), 0, 0)
  const next = run(state, tab(-1))
  assert.ok(next.doc.eq(state.doc))
  assert.deepEqual(caret(next), {row: 0, col: 0})
})

test("Enter moves down the column, appending a row from the last row", () => {
  assert.deepEqual(caret(run(inCell(stateWithTable(), 0, 1), enter)), {row: 1, col: 1})
  const appended = run(inCell(stateWithTable(), 2, 1), enter)
  assert.equal(tableOf(appended).map.height, 4)
  assert.deepEqual(caret(appended), {row: 3, col: 1})
})

test("Enter outside a table is left to the other keymaps; in a cell selection it is consumed", () => {
  assert.equal(enter(stateWithTable()), false)
  const state = selectCell(1, 1)
  assert.ok(run(state, enter).doc.eq(state.doc))
})

test("Shift-Enter inserts a hard break spelled <br>", () => {
  const {state, source} = open(tableSource())
  const next = run(inCell(state, 1, 0), lineBreak)
  const cell = next.doc.nodeAt(cellPos(tableOf(next), 1, 0))!
  assert.equal(cell.lastChild!.type.name, "hard_break")
  assert.equal(cell.lastChild!.attrs.spelling, "<br>")
  assert.match(source(next), /\| r1c0<br> \|/u)
  assert.equal(lineBreak(stateWithTable()), false)
})

test("Mod-Enter exits below, creating a paragraph when the table is last", () => {
  const moved = run(inCell(stateWithTable(), 1, 1), exitTable(1))
  assert.equal(moved.selection.$head.parent.textContent, "after")
  const state = inCell(stateWithTable(3, 3, false), 1, 1)
  const created = run(state, exitTable(1))
  assert.equal(created.doc.childCount, state.doc.childCount + 1)
  assert.equal(created.selection.$head.parent.type.name, "paragraph")
  assert.equal(created.selection.$head.pos, tablePos + tableOf(state).node.nodeSize + 1)
})

test("Mod-Shift-Enter exits above into the paragraph before the table", () => {
  const moved = run(inCell(stateWithTable(), 1, 1), exitTable(-1))
  assert.equal(moved.selection.$head.parent.textContent, "p")
  assert.equal(moved.selection.$head.parentOffset, 1)
})

test("Backspace in an empty cell does nothing; elsewhere it is left to the default", () => {
  const added = run(inCell(stateWithTable(), 1, 0), addRowAt(tablePos, 2))
  assert.ok(run(added, emptyCellDelete).doc.eq(added.doc))
  assert.equal(emptyCellDelete(inCell(stateWithTable(), 1, 0)), false)
})

test("Backspace clears a selected rectangle including ordinary headers, preserving shape and exact undo bytes", () => {
  const source = "| Head   | Other |\r\n| :-- | --: |\r\n| body    | value |\r\n"
  const opened = open(source)
  const table = tableOf(opened.state)
  const selected = opened.state.apply(opened.state.tr.setSelection(CellSelection.create(opened.state.doc, cellPos(table, 0, 0), cellPos(table, 1, 1))))
  const cleared = key(selected, [tableKeymap()], "Backspace")
  assert.deepEqual(grid(cleared), [["", ""], ["", ""]])
  assert.ok(cleared.selection instanceof CellSelection)
  assert.deepEqual(tableOf(cleared).node.child(0).content.content.map(cell => cell.attrs.align), ["left", "right"])
  assert.equal(opened.source(run(cleared, undo)), source)
  assert.equal(clearSelectedCells(inCell(opened.state, 1, 0)), false, "caret deletion remains native")
})

test("selected-cell clearing is one undo step between adjacent typing edits", () => {
  let state = inCell(stateWithTable(), 1, 0)
  state = state.applyTransaction(state.tr.insertText("!")).state
  const typed = grid(state)
  state = state.apply(state.tr.setSelection(CellSelection.create(state.doc, cellPos(tableOf(state), 1, 0))))
  state = run(state, clearSelectedCells)
  assert.equal(undoDepth(state), 2)
  state = state.apply(state.tr.setSelection(caretInCell(state.doc, cellPos(tableOf(state), 1, 0))))
  state = state.applyTransaction(state.tr.insertText("after")).state
  assert.equal(undoDepth(state), 3)
  const undoneTyping = run(state, undo)
  assert.equal(grid(undoneTyping)[1][0], "")
  assert.deepEqual(grid(run(undoneTyping, undo)), typed)
})

test("Delete on a cell rectangle removes its body rows once, pins the header and restores exact source on undo", () => {
  const source = tableSource(4)
  const opened = open(source)
  const table = tableOf(opened.state)
  const selected = opened.state.apply(opened.state.tr.setSelection(CellSelection.create(opened.state.doc, cellPos(table, 0, 1), cellPos(table, 2, 2))))
  const deleted = key(selected, [tableKeymap()], "Delete")
  assert.deepEqual(grid(deleted), [["r0c0", "r0c1", "r0c2"], ["r3c0", "r3c1", "r3c2"]])
  assert.equal(undoDepth(deleted), 1)
  assert.equal(opened.source(run(deleted, undo)), source)
  const onlyHeader = run(deleted.apply(deleted.tr.setSelection(CellSelection.create(deleted.doc, cellPos(tableOf(deleted), 1, 0)))), deleteSelectedRows)
  assert.equal(tableOf(onlyHeader).map.height, 1)
  assert.deepEqual(grid(run(onlyHeader.apply(onlyHeader.tr.setSelection(CellSelection.create(onlyHeader.doc, cellPos(tableOf(onlyHeader), 0, 0)))), deleteSelectedRows)), [grid(onlyHeader)[0]])
  assert.equal(deleteSelectedRows(inCell(opened.state, 1, 0)), false)
})

test("Backspace at the start of the paragraph after a table selects the table", () => {
  const state = stateWithTable()
  const after = tablePos + tableOf(state).node.nodeSize + 1
  const atStart = state.apply(state.tr.setSelection(TextSelection.create(state.doc, after)))
  const selected = run(atStart, selectAdjacentTable(-1))
  assert.ok(selected.selection instanceof NodeSelection, "tableEditing keeps a table node selection")
  assert.equal(selected.selection.from, tablePos)
  assert.equal(selectAdjacentTable(-1)(state.apply(state.tr.setSelection(TextSelection.create(state.doc, after + 1)))), false)
})

test("Escape widens caret → cell → table", () => {
  const cell = run(inCell(stateWithTable(), 1, 1), widenSelection)
  assert.ok(cell.selection instanceof CellSelection)
  const whole = run(cell, widenSelection)
  assert.ok(whole.selection instanceof NodeSelection)
  assert.equal(whole.selection.from, tablePos)
  assert.equal(widenSelection(whole), false)
})

const directions = [
  {name: "Left", axis: "horiz", dir: -1, move: {row: 1, col: 0}},
  {name: "Right", axis: "horiz", dir: 1, move: {row: 1, col: 2}},
  {name: "Up", axis: "vert", dir: -1, move: {row: 0, col: 1}},
  {name: "Down", axis: "vert", dir: 1, move: {row: 2, col: 1}},
] as const

for (const {name, axis, dir, move} of directions) {
  test(`Arrow${name} moves a cell selection to the adjacent cell`, () => {
    const next = press(selectCell(1, 1), cellSelectionArrow(axis, dir))!
    assert.ok(next.selection instanceof CellSelection)
    assert.deepEqual(caret(next), move)
  })
}

test("arrows from a cell selection stop at table edges", () => {
  const state = selectCell(0, 0)
  assert.ok(press(state, cellSelectionArrow("horiz", -1))!.selection.eq(state.selection))
  assert.ok(press(state, cellSelectionArrow("vert", -1))!.selection.eq(state.selection))
})

test("a non-empty text selection is left to native collapse, not a cell jump", () => {
  const state = inCell(stateWithTable(), 1, 1)
  const {from, to} = state.selection
  const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from - 4, to)))
  for (const [axis, dir] of [["horiz", -1], ["horiz", 1], ["vert", -1], ["vert", 1]] as const) {
    assert.equal(press(selected, arrow(axis, dir)), null)
  }
})

test("leaving a table that ends the document creates a paragraph below", () => {
  for (const [axis, col] of [["vert", 0], ["horiz", 2]] as const) {
    const state = inCell(stateWithTable(3, 3, false), 2, col)
    const next = press(state, arrow(axis, 1))!
    assert.equal(next.doc.childCount, state.doc.childCount + 1)
    assert.equal(next.selection.$head.parent, next.doc.child(2))
    assert.equal(next.doc.child(2).type.name, "paragraph")
  }
})

test("leaving a table that starts the document creates a paragraph above", () => {
  const {state: start} = open("| a | b |\n| - | - |\n| 1 | 2 |\n\nafter\n")
  const table = tableAt(start.doc, 0)!
  const atFirst = start.apply(start.tr.setSelection(caretInCell(start.doc, cellPos(table, 0, 0), "start")))
  for (const command of [arrow("vert", -1), arrow("horiz", -1), exitTable(-1)]) {
    const next = press(atFirst, command)!
    assert.equal(next.doc.firstChild!.type.name, "paragraph")
    assert.equal(next.selection.$head.parent, next.doc.firstChild)
  }
})

test("arrows exit into an existing block without creating one", () => {
  const state = stateWithTable()
  const next = press(inCell(state, 2, 1), arrow("vert", 1))!
  assert.equal(next.doc.childCount, state.doc.childCount)
  assert.equal(next.selection.$head.parent.textContent, "after")
  assert.equal(next.selection.$head.parentOffset, 0)
})

test("caret arrows at a cell edge move between cells", () => {
  assert.deepEqual(caret(press(inCell(stateWithTable(), 1, 1, "end"), arrow("horiz", 1))!), {row: 1, col: 2})
  assert.deepEqual(caret(press(inCell(stateWithTable(), 1, 1, "start"), arrow("horiz", -1))!), {row: 1, col: 0})
  assert.deepEqual(caret(press(inCell(stateWithTable(), 1, 1), arrow("vert", -1))!), {row: 0, col: 1})
  // Not at the textblock edge: the browser moves by line inside the cell.
  assert.equal(press(inCell(stateWithTable(), 1, 1), arrow("vert", -1), false), null)
  // Mid-text, Left/Right move inside the cell natively.
  assert.equal(press(inCell(stateWithTable(), 1, 1, "start"), arrow("horiz", 1)), null)
})

test("vertical arrows enter a table from the blocks around it", () => {
  const state = stateWithTable()
  const inP = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)))
  assert.deepEqual(caret(press(inP, enterTable(1))!), {row: 0, col: 0})
  const after = tablePos + tableOf(state).node.nodeSize + 1
  const inAfter = state.apply(state.tr.setSelection(TextSelection.create(state.doc, after)))
  assert.deepEqual(caret(press(inAfter, enterTable(-1))!), {row: 2, col: 0})
  assert.equal(press(inP, enterTable(-1)), null)
})

test("Shift-Arrow at a cell edge starts a cell selection and extends it", () => {
  const first = press(inCell(stateWithTable(), 1, 1, "end"), extendCells("horiz", 1))!
  assert.ok(first.selection instanceof CellSelection)
  assert.deepEqual(caret(first), {row: 1, col: 2})
  const second = press(first, extendCells("vert", 1))!
  const selection = second.selection as CellSelection
  assert.deepEqual(caret(second), {row: 2, col: 2})
  assert.equal(selection.$anchorCell.pos, cellPos(tableOf(second), 1, 1))
  assert.equal(press(second, extendCells("vert", 1)), null, "no cell below the last row")
})

test("Tab and Enter in a table inside a list item leave the list untouched", () => {
  const {state: opened, source} = open("- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n- next\n")
  const keymaps = [tableKeymap(), listKeymap(schema.nodes.list_item)]
  const list = (state: EditorState) => {
    const node = state.doc.firstChild!
    return {items: node.childCount, first: node.child(0).childCount, text: node.child(1).textContent}
  }
  const before = list(opened)

  let state = key(inCell(opened, 0, 1), keymaps, "Tab")
  assert.deepEqual(caret(state), {row: 1, col: 0})
  state = key(state, keymaps, "Enter", true)
  assert.equal(state.selection.$head.parent.type.name, "table_cell", "Shift-Enter stays in the cell")
  state = key(inCell(opened, 0, 1), keymaps, "Enter")
  assert.deepEqual(caret(state), {row: 1, col: 1})
  state = key(state, keymaps, "Enter")
  assert.deepEqual(caret(state), {row: 2, col: 1})
  state = key(inCell(state, 2, 1), keymaps, "Tab")
  assert.deepEqual(caret(state), {row: 3, col: 0})
  state = key(state, keymaps, "Tab", true)
  assert.deepEqual(caret(state), {row: 2, col: 1})

  assert.deepEqual(list(state), before)
  assert.equal(tableOf(state).map.height, 4)
  assert.equal(source(state), "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n  |  |  |\n  |  |  |\n- next\n")
})

test("an appended row adds exactly one line to the Markdown", () => {
  const {state, source} = open(tableSource())
  const before = source(state)
  const after = source(run(lastCell(), tab(1)))
  const lines = before.split("\n")
  const index = lines.indexOf("| r2c0 | r2c1 | r2c2 |") + 1
  assert.deepEqual(after.split("\n"), [...lines.slice(0, index), "|  |  |  |", ...lines.slice(index)])
})

test("two quick structural actions are two undo steps, separate from typing around them", () => {
  let state = inCell(stateWithTable(4), 1, 0)
  state = state.apply(state.tr.insertText("!"))
  const typed = state
  state = run(state, addRowAt(tablePos, 1))
  const added = state
  state = run(state, deleteColumnAt(tablePos, 2))
  state = state.apply(state.tr.insertText("?"))
  assert.equal(undoDepth(state), 4)
  state = run(state, undo)
  state = run(state, undo)
  assert.deepEqual(grid(state), grid(added))
  assert.deepEqual(grid(run(state, undo)), grid(typed))
})

test("the header row is pinned: it is never deleted and rows are only added below it", () => {
  const state = stateWithTable(3)
  assert.equal(deleteRowAt(tablePos, 0)(state), false)
  assert.equal(addRowAt(tablePos, 0)(state), false)
  const deleted = run(state, deleteRowAt(tablePos, 2))
  assert.deepEqual(grid(deleted).map((row) => row[0]), ["r0c0", "r1c0"])
  const headerOnly = run(deleted, deleteRowAt(tablePos, 1))
  assert.equal(tableOf(headerOnly).map.height, 1)
  assert.equal(deleteRowAt(tablePos, 0)(headerOnly), false)
})

test("the last column cannot be deleted", () => {
  let state = stateWithTable(2, 2)
  state = run(state, deleteColumnAt(tablePos, 0))
  assert.deepEqual(grid(state), [["r0c1"], ["r1c1"]])
  assert.equal(deleteColumnAt(tablePos, 0)(state), false)
})

test("added rows are body rows inheriting column alignment; added columns get a header cell", () => {
  const withRow = run(stateWithTable(2), addRowAt(tablePos, 1))
  assert.deepEqual(grid(withRow).map((row) => row[0]), ["r0c0", "", "r1c0"])
  const row = tableOf(withRow).node.child(1)
  assert.deepEqual(row.content.content.map((cell) => cell.attrs.align), [null, "center", "right"])
  assert.deepEqual(row.content.content.map((cell) => cell.type.name), ["table_cell", "table_cell", "table_cell"])

  for (const rows of [1, 2]) {
    const withColumn = run(stateWithTable(rows), addColumnAt(tablePos, 3))
    const table = tableOf(withColumn).node
    assert.equal(table.child(0).child(3).type.name, "table_header")
    if (rows > 1) assert.equal(table.child(1).child(3).type.name, "table_cell")
    assert.deepEqual(caret(withColumn), {row: 0, col: 3})
  }
})

test("Enter from a header-only table appends a body row", () => {
  const next = run(inCell(stateWithTable(1), 0, 1), enter)
  assert.deepEqual(tableOf(next).node.content.content.map((row) => row.child(0).type.name), ["table_header", "table_cell"])
  assert.deepEqual(caret(next), {row: 1, col: 1})
})

test("a table ending its list item exits into the next item", () => {
  const {state: opened} = open("- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n- next\n")
  const down = press(inCell(opened, 1, 0), arrow("vert", 1))!
  assert.ok(down.doc.eq(opened.doc))
  assert.equal(down.selection.$head.parent.textContent, "next")
  assert.equal(down.selection.$head.parentOffset, 0)
})

test("Mod-Enter and Mod-Shift-Enter between two tables create a paragraph; arrows enter the next table", () => {
  const {state: opened} = open("| a |\n| - |\n| 1 |\n\n| b |\n| - |\n| 2 |\n")
  const first = tableAt(opened.doc, 0)!
  const second = tableAt(opened.doc, first.node.nodeSize)!
  const inFirst = opened.apply(opened.tr.setSelection(caretInCell(opened.doc, cellPos(first, 1, 0))))
  const inSecond = opened.apply(opened.tr.setSelection(caretInCell(opened.doc, cellPos(second, 0, 0))))
  for (const [state, command] of [[inFirst, exitTable(1)], [inSecond, exitTable(-1)]] as const) {
    const next = run(state, command)
    assert.deepEqual(next.doc.content.content.slice(0, 3).map((node) => node.type.name), ["table", "paragraph", "table"])
    assert.equal(next.selection.$head.parent, next.doc.child(1))
  }
  assert.equal(press(inFirst, arrow("vert", 1))!.selection.$head.parent.type.name, "table_header")
})

test("leaving a quoted table stops at a leaf block after the quote", () => {
  const {state: opened} = open("> | a |\n> | - |\n> | 1 |\n\n---\n\nafter\n")
  const next = press(inCell(opened, 1, 0), arrow("vert", 1))!
  assert.deepEqual(next.doc.content.content.slice(0, 3).map((node) => node.type.name), ["blockquote", "paragraph", "horizontal_rule"])
  assert.equal(next.selection.$head.parent, next.doc.child(1))
})

test("leaving a table at the end of a document-final list item adds no bytes", () => {
  const source = "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n"
  const {state: opened, source: write} = open(source)
  for (const command of [arrow("vert", 1), exitTable(1)]) {
    const next = press(inCell(opened, 1, 0), command)!
    assert.equal(next.selection.$head.depth, 1, "caret after the list, not inside the item")
    assert.equal(next.selection.$head.parent.type.name, "paragraph")
    assert.equal(write(next), source)
  }
})
