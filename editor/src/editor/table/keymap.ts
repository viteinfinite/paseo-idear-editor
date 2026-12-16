import {chainCommands} from "prosemirror-commands"
import {keymap} from "prosemirror-keymap"
import {NodeSelection, Selection, TextSelection, type Command, type EditorState, type Plugin, type Transaction} from "prosemirror-state"
import {CellSelection, goToNextCell, nextCell} from "prosemirror-tables"
import type {EditorView} from "prosemirror-view"
import {caretInCell, cellPos, isCell, isTable, selectedCell, tableAt} from "./cells.js"
import {addRowAt, clearSelectedCells, deleteSelectedRows} from "./structure.js"
import {isFrontmatter} from "../frontmatter/source.js"

type Axis = "horiz" | "vert"
type Dir = 1 | -1

/**
 * Table keys (spec 023 requirement 8). They run ahead of the list keymap, so
 * Tab and Enter in a table inside a list item never sink or split the item,
 * and ahead of `tableEditing()`, whose arrow handling assumes block cells.
 */
export function tableKeymap(): Plugin {
  const vertical = (dir: Dir): Command => chainCommands(
    cellSelectionArrow("vert", dir), enterTable(dir), arrow("vert", dir))
  const horizontal = (dir: Dir): Command => chainCommands(cellSelectionArrow("horiz", dir), arrow("horiz", dir))
  return keymap({
    "Tab": tab(1),
    "Shift-Tab": tab(-1),
    "Enter": enter,
    "Shift-Enter": lineBreak,
    "Mod-Enter": exitTable(1),
    "Mod-Shift-Enter": exitTable(-1),
    "ArrowUp": vertical(-1),
    "ArrowDown": vertical(1),
    "ArrowLeft": horizontal(-1),
    "ArrowRight": horizontal(1),
    "Shift-ArrowUp": extendCells("vert", -1),
    "Shift-ArrowDown": extendCells("vert", 1),
    "Shift-ArrowLeft": extendCells("horiz", -1),
    "Shift-ArrowRight": extendCells("horiz", 1),
    "Backspace": chainCommands(clearSelectedCells, emptyCellDelete, selectAdjacentTable(-1)),
    "Delete": chainCommands(deleteSelectedRows, emptyCellDelete, selectAdjacentTable(1)),
    "Escape": widenSelection,
  })
}

/** Tab/Shift-Tab move between cells; Tab in the last cell appends a row, Shift-Tab in the first stays. */
export function tab(dir: Dir): Command {
  return (state, dispatch) => {
    const cell = selectedCell(state)
    if (!cell) return false
    if (dir < 0 && isFrontmatter(cell.node) && cell.row === 1 && cell.col === 0) return true
    if (goToNextCell(dir)(state, dispatch)) return true
    if (dir > 0) return addRowAt(cell.pos, cell.map.height)(state, dispatch)
    return true
  }
}

/**
 * Enter moves to the same column in the next row, appending a row from the
 * last one. Every Enter in a table is consumed: the base keymap's `splitBlock`
 * would split an inline cell into two cells.
 */
export const enter: Command = (state, dispatch) => {
  const cell = selectedCell(state)
  if (!cell) return false
  if (state.selection instanceof CellSelection) return true
  if (cell.row < cell.map.height - 1) {
    dispatch?.(state.tr.setSelection(caretInCell(state.doc, cellPos(cell, cell.row + 1, cell.col), "end")).scrollIntoView())
    return true
  }
  return addRowAt(cell.pos, cell.row + 1, cell.col)(state, dispatch)
}

/** Shift-Enter writes a `<br>`, the only line break a GFM cell can hold. */
export const lineBreak: Command = (state, dispatch) => {
  if (!selectedCell(state) || state.selection instanceof CellSelection) return false
  dispatch?.(state.tr.replaceSelectionWith(state.schema.nodes.hard_break.create({spelling: "<br>"})).scrollIntoView())
  return true
}

/** Mod-Enter leaves the table below, Mod-Shift-Enter above, creating a paragraph when needed. */
export function exitTable(dir: Dir): Command {
  return (state, dispatch) => {
    const cell = selectedCell(state)
    if (!cell) return false
    dispatch?.(leaveTable(state, cell.pos, dir, true).scrollIntoView())
    return true
  }
}

/**
 * Leave the table at `tablePos` towards `dir`, with the caret on the side
 * facing the table. A table ending its list item or quote leaves through the
 * container: the first block beyond it is the neighbour. A text block there
 * takes the caret; a leaf block (a thematic break, a locked atom) or the
 * document edge gets a new paragraph at that level, so a document-final list
 * item gains no bytes until the user types. An exit (`exit`) never lands in a
 * table: next to one it creates a paragraph beside the table.
 */
export function leaveTable(state: EditorState, tablePos: number, dir: Dir, exit = false): Transaction {
  const table = state.doc.nodeAt(tablePos)!
  if (dir < 0 && isFrontmatter(table)) return state.tr
  const edge = dir > 0 ? tablePos + table.nodeSize : tablePos
  let $pos = state.doc.resolve(edge)
  while ($pos.depth > 0 && (dir > 0 ? $pos.index() === $pos.parent.childCount : $pos.index() === 0)) {
    $pos = state.doc.resolve(dir > 0 ? $pos.after() : $pos.before())
  }
  const neighbour = dir > 0 ? $pos.nodeAfter : $pos.nodeBefore
  if (!neighbour || neighbour.isAtom) return withParagraph(state, $pos.pos)
  const target = Selection.findFrom($pos, dir, true)
  if (!target) return withParagraph(state, $pos.pos)
  if (exit && (isTable(neighbour) || isCell(target.$head.parent))) return withParagraph(state, edge)
  return state.tr.setSelection(target)
}

function withParagraph(state: EditorState, pos: number): Transaction {
  const tr = state.tr.insert(pos, state.schema.nodes.paragraph.create())
  return tr.setSelection(TextSelection.create(tr.doc, pos + 1))
}

/**
 * prosemirror-tables looks for the cell one level above the caret's parent,
 * which assumes block cells. With `inline*` cells the cell is the textblock
 * itself, so its edge detection never fires; this re-implements it.
 */
function cellEdge(state: EditorState, view: EditorView, axis: Axis, dir: Dir): number | null {
  const selection = state.selection
  if (!(selection instanceof TextSelection) || !isCell(selection.$head.parent)) return null
  const {$head} = selection
  if (axis === "horiz" && (dir < 0 ? $head.parentOffset > 0 : $head.parentOffset < $head.parent.content.size)) return null
  const direction = axis === "vert" ? (dir > 0 ? "down" : "up") : (dir > 0 ? "right" : "left")
  return view.endOfTextblock(direction) ? $head.before() : null
}

/**
 * Plain arrows from a CellSelection move it to the adjacent cell, stopping at
 * the table's edges. This runs before prosemirror-tables' handler, whose
 * `Selection.near($headCell, -1)` lands Left/Up in the previous cell.
 */
export function cellSelectionArrow(axis: Axis, dir: Dir): Command {
  return (state, dispatch) => {
    const selection = state.selection
    if (!(selection instanceof CellSelection)) return false
    const $next = nextCell(selection.$headCell, axis, dir)
    if ($next) dispatch?.(state.tr.setSelection(new CellSelection($next)).scrollIntoView())
    return true
  }
}

/**
 * Cell-aware caret arrows. At a cell's edge the caret moves to the adjacent
 * cell (same column for Up/Down); past the table's edge it leaves the table.
 * A non-empty text selection is left to collapse natively.
 */
export function arrow(axis: Axis, dir: Dir): Command {
  return (state, dispatch, view) => {
    if (!view) return false
    const selection = state.selection
    if (selection instanceof CellSelection || !selection.empty) return false
    const edge = cellEdge(state, view, axis, dir)
    if (edge === null) return false
    const $cell = state.doc.resolve(edge)
    const tablePos = $cell.before(-1)
    const table = $cell.node(-1)
    const metadataCell = selectedCell(state)
    if (dir < 0 && isFrontmatter(table) && metadataCell?.row === 1 && (axis === "vert" || metadataCell.col === 0)) return true
    const cellEnd = edge + $cell.nodeAfter!.nodeSize
    const tableEdge = axis === "horiz" && (dir < 0 ? edge === tablePos + 2 : cellEnd === tablePos + table.nodeSize - 2)
    const $next = axis === "vert" ? nextCell($cell, "vert", dir) : null
    if (tableEdge || (axis === "vert" && !$next)) {
      dispatch?.(leaveTable(state, tablePos, dir).scrollIntoView())
      return true
    }
    const next = axis === "horiz" ? Selection.near(state.doc.resolve(selection.head + dir), dir) : Selection.near($next!, 1)
    dispatch?.(state.tr.setSelection(next).scrollIntoView())
    return true
  }
}

/** Shift-Arrow at a cell edge starts a CellSelection; further presses extend it. */
export function extendCells(axis: Axis, dir: Dir): Command {
  return (state, dispatch, view) => {
    if (!view) return false
    const selection = state.selection
    let cells: CellSelection
    if (selection instanceof CellSelection) cells = selection
    else {
      const edge = cellEdge(state, view, axis, dir)
      if (edge === null) return false
      cells = new CellSelection(state.doc.resolve(edge))
    }
    const $head = nextCell(cells.$headCell, axis, dir)
    if (!$head) return false
    dispatch?.(state.tr.setSelection(new CellSelection(cells.$anchorCell, $head)).scrollIntoView())
    return true
  }
}

/**
 * ArrowDown on the last line of the block above a table lands in the first
 * header cell; ArrowUp on the first line of the block below lands in the last
 * row, in the column under the caret when it lines up with one.
 */
export function enterTable(dir: Dir): Command {
  return (state, dispatch, view) => {
    const selection = state.selection
    if (!view || !(selection instanceof TextSelection) || !selection.empty || isCell(selection.$head.parent)) return false
    const $edge = state.doc.resolve(dir > 0 ? selection.$head.after() : selection.$head.before())
    const neighbour = dir > 0 ? $edge.nodeAfter : $edge.nodeBefore
    if (!isTable(neighbour) || !view.endOfTextblock(dir > 0 ? "down" : "up")) return false
    const table = tableAt(state.doc, dir > 0 ? $edge.pos : $edge.pos - neighbour!.nodeSize)!
    let target: TextSelection
    if (dir > 0) target = caretInCell(state.doc, cellPos(table, 0, 0))
    else {
      const x = view.coordsAtPos(selection.head).left
      const row = table.map.height - 1
      let col = 0
      for (let column = 0; column < table.map.width; column += 1) {
        const dom = view.nodeDOM(cellPos(table, row, column)) as HTMLElement | null
        if (!dom?.getBoundingClientRect) continue
        const rect = dom.getBoundingClientRect()
        if (x >= rect.left && x < rect.right) col = column
      }
      target = caretInCell(state.doc, cellPos(table, row, col), "end")
    }
    dispatch?.(state.tr.setSelection(target).scrollIntoView())
    return true
  }
}

/** Escape widens the selection: caret → cell (CellSelection) → whole table (NodeSelection). */
export const widenSelection: Command = (state, dispatch) => {
  const cell = selectedCell(state)
  if (!cell) return false
  const next = state.selection instanceof CellSelection
    ? NodeSelection.create(state.doc, cell.pos)
    : new CellSelection(state.doc.resolve(cell.cellPos))
  dispatch?.(state.tr.setSelection(next))
  return true
}

/** Backspace or Delete in an empty cell does nothing, rather than touching structure. */
export const emptyCellDelete: Command = (state) => {
  const cell = selectedCell(state)
  return Boolean(cell && state.selection.empty && !state.doc.nodeAt(cell.cellPos)!.content.size)
}

/**
 * Backspace at the start of the block after a table (or Delete at the end of
 * the block before one) selects the table instead of merging into a cell.
 */
export function selectAdjacentTable(dir: Dir): Command {
  return (state, dispatch) => {
    const {$head, empty} = state.selection
    if (!empty || !$head.parent.isTextblock || isCell($head.parent)) return false
    if (dir < 0 ? $head.parentOffset !== 0 : $head.parentOffset !== $head.parent.content.size) return false
    const $edge = state.doc.resolve(dir < 0 ? $head.before() : $head.after())
    const neighbour = dir < 0 ? $edge.nodeBefore : $edge.nodeAfter
    if (!isTable(neighbour)) return false
    dispatch?.(state.tr.setSelection(NodeSelection.create(state.doc, dir < 0 ? $edge.pos - neighbour!.nodeSize : $edge.pos)))
    return true
  }
}
