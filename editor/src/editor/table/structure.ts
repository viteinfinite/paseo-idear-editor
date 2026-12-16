import {closeHistory} from "prosemirror-history"
import {Fragment, type Node} from "prosemirror-model"
import {EditorState, Plugin, PluginKey, TextSelection, type Command, type Transaction} from "prosemirror-state"
import {CellSelection, addColumn, addRow, moveTableColumn, removeColumn, removeRow} from "prosemirror-tables"
import type {Align} from "../schema.js"
import {caretInCell, cellPos, tableAt, tableRect} from "./cells.js"
import {normalizeTables} from "./normalize.js"
import {isFrontmatter} from "../frontmatter/source.js"
import {validFrontmatterStructure} from "../frontmatter/editing.js"

/**
 * Structural commands address a table by its position, not the selection, so
 * row and column handles can act on rows that do not hold the caret. The
 * header row is pinned: it is never deleted and no row is added above it. The
 * last column is never deleted; the block handle deletes the whole table.
 */

/** Backspace clears selected cell contents, retaining grid shape and fixed YAML headers. */
export const clearSelectedCells: Command = (state, dispatch) => {
  const selection = state.selection
  if (!(selection instanceof CellSelection)) return false
  const tablePos = selection.$anchorCell.before(-1)
  const editable: {pos: number; size: number}[] = []
  selection.forEachCell((cell, pos) => {
    if (cell.type.name !== "frontmatter_header" && cell.content.size) editable.push({pos, size: cell.content.size})
  })
  if (dispatch && editable.length) {
    // Replacing the table as one step restores its original node identities
    // and exact source bytes on undo, while keeping the cell rectangle selected.
    const tr = replaceTable(state, tablePos, scratch => {
      const edit = scratch.tr
      for (const {pos, size} of editable.sort((left, right) => right.pos - left.pos)) edit.delete(pos + 1, pos + 1 + size)
      return edit
    })!
    dispatch(structural(tr))
  }
  return true
}

/** Delete removes selected body rows together; the header stays and YAML validates once. */
export const deleteSelectedRows: Command = (state, dispatch) => {
  const selection = state.selection
  if (!(selection instanceof CellSelection)) return false
  const tablePos = selection.$anchorCell.before(-1)
  const table = tableAt(state.doc, tablePos)!
  const rect = table.map.rectBetween(selection.$anchorCell.pos - tablePos - 1, selection.$headCell.pos - tablePos - 1)
  const first = Math.max(1, rect.top)
  if (first >= rect.bottom) return true
  const rows: Node[] = []
  table.node.forEach((row, _offset, index) => {if (index < first || index >= rect.bottom) rows.push(row)})
  const next = table.node.copy(Fragment.from(rows))
  // A rejected property removal is still handled: falling through to the base
  // keymap would clear cells instead of preserving the invalid dependency.
  if (!validFrontmatterStructure(next, state, dispatch)) return true
  if (dispatch) {
    const tr = state.tr.replaceWith(tablePos, tablePos + table.node.nodeSize, next)
    const remaining = tableAt(tr.doc, tablePos)!
    tr.setSelection(caretInCell(tr.doc, cellPos(remaining, Math.min(first, remaining.map.height - 1), rect.left), "end"))
    dispatch(structural(tr))
  }
  return true
}

/** Insert a body row at `index` (1..height) and put the caret in column `col`. */
export function addRowAt(tablePos: number, index: number, col = 0): Command {
  return (state, dispatch) => {
    const table = tableAt(state.doc, tablePos)
    if (!table || index < 1 || index > table.map.height) return false
    if (dispatch) {
      const tr = addRow(state.tr, tableRect(table), index)
      const next = tableAt(tr.doc, tablePos)!
      if (isFrontmatter(table.node)) {
        for (let column = 0; column < 2; column += 1) tr.setNodeMarkup(cellPos(next, index, column), state.schema.nodes.frontmatter_cell)
      }
      // New cells take their column's alignment, so the grid renders as written.
      for (let column = 0; column < next.map.width; column += 1) {
        const align = next.node.child(0).child(column).attrs.align
        const pos = cellPos(next, index, column)
        if (tr.doc.nodeAt(pos)!.attrs.align !== align) tr.setNodeAttribute(pos, "align", align)
      }
      tr.setSelection(caretInCell(tr.doc, cellPos(next, index, Math.min(col, next.map.width - 1))))
      dispatch(structural(tr))
    }
    return true
  }
}

/** Insert an empty column at `index` (0..width) and put the caret in its header cell. */
export function addColumnAt(tablePos: number, index: number): Command {
  return (state, dispatch) => {
    const table = tableAt(state.doc, tablePos)
    if (!table || isFrontmatter(table.node) || index < 0 || index > table.map.width) return false
    if (dispatch) {
      const tr = replaceTable(state, tablePos, (scratch) => addColumn(scratch.tr, tableRect(table), index))!
      const next = tableAt(tr.doc, tablePos)!
      // A header-only table reads as a header column, so upstream adds a body cell there.
      const header = cellPos(next, 0, index)
      if (tr.doc.nodeAt(header)!.type !== state.schema.nodes.table_header) {
        tr.setNodeMarkup(header, state.schema.nodes.table_header)
      }
      tr.setSelection(caretInCell(tr.doc, header))
      dispatch(structural(tr))
    }
    return true
  }
}

/** Delete a body row; the header row and a table's only row stay. */
export function deleteRowAt(tablePos: number, row: number): Command {
  return (state, dispatch) => {
    const table = tableAt(state.doc, tablePos)
    if (!table || row < 1 || row >= table.map.height) return false
    const tr = state.tr
    removeRow(tr, tableRect(table), row)
    if (!validFrontmatterStructure(tr.doc.nodeAt(tablePos)!, state, dispatch)) return false
    if (dispatch) {
      const next = tableAt(tr.doc, tablePos)!
      const col = Math.min(focusCol(state, tablePos), next.map.width - 1)
      tr.setSelection(caretInCell(tr.doc, cellPos(next, Math.min(row, next.map.height - 1), col), "end"))
      dispatch(structural(tr))
    }
    return true
  }
}

/** Delete a column; the last remaining column stays. */
export function deleteColumnAt(tablePos: number, col: number): Command {
  return (state, dispatch) => {
    const table = tableAt(state.doc, tablePos)
    if (!table || isFrontmatter(table.node) || col < 0 || col >= table.map.width || table.map.width === 1) return false
    if (dispatch) {
      const tr = replaceTable(state, tablePos, (scratch) => {
        const edit = scratch.tr
        removeColumn(edit, tableRect(table), col)
        return edit
      })!
      const next = tableAt(tr.doc, tablePos)!
      tr.setSelection(caretInCell(tr.doc, cellPos(next, 0, Math.min(col, next.map.width - 1)), "end"))
      dispatch(structural(tr))
    }
    return true
  }
}

/**
 * Move body row `from` to index `to` (both 1..height-1; the header is pinned).
 * prosemirror-tables' `moveTableRow` rebuilds every row node, which loses the
 * row identity the serializer keys cached bytes on and rewrites the whole
 * table. Here the rows between the two indexes are replaced by the same row
 * node objects in their new order, so only the moved line changes in the Markdown.
 */
export function moveRowAt(tablePos: number, from: number, to: number): Command {
  return (state, dispatch) => {
    const table = tableAt(state.doc, tablePos)
    const height = table?.map.height ?? 0
    if (!table || from === to || from < 1 || to < 1 || from >= height || to >= height) return false
    const rows: Node[] = []
    table.node.forEach((row) => rows.push(row))
    const [first, last] = from < to ? [from, to] : [to, from]
    const span = rows.slice(first, last + 1)
    const [moved] = span.splice(from - first, 1)
    span.splice(to - first, 0, moved)
    const col = Math.min(focusCol(state, tablePos), table.map.width - 1)
    const tr = state.tr.replaceWith(rowStart(table.node, tablePos, first), rowStart(table.node, tablePos, last + 1), Fragment.from(span))
    if (!validFrontmatterStructure(tr.doc.nodeAt(tablePos)!, state, dispatch)) return false
    if (dispatch) {
      tr.setSelection(caretInCell(tr.doc, cellPos(tableAt(tr.doc, tablePos)!, to, col), "end"))
      dispatch(structural(tr))
    }
    return true
  }
}

/**
 * Move column `from` to index `to`. Cells keep their attributes, so each
 * column's alignment moves with it. `moveTableColumn` finds the table from
 * the selection (its `pos` option alone is not enough) and reads the indexes
 * relative to that table, so it runs on a scratch state whose caret is inside
 * the target table. The delimiter row is always regenerated: its cells no
 * longer line up with the columns even when the alignments read the same.
 */
export function moveColumnAt(tablePos: number, from: number, to: number): Command {
  return (state, dispatch) => {
    const table = tableAt(state.doc, tablePos)
    const width = table?.map.width ?? 0
    if (!table || isFrontmatter(table.node) || from === to || from < 0 || to < 0 || from >= width || to >= width) return false
    const tr = replaceTable(state, tablePos, (scratch) => {
      const inTable = EditorState.create({schema: state.schema, doc: scratch.doc, selection: caretInCell(scratch.doc, cellPos(table, 0, 0))})
      let moved: Transaction | null = null
      moveTableColumn({from, to, select: false})(inTable, (result) => { moved = result })
      return moved
    }, {delimiter: null})
    if (!tr) return false
    if (dispatch) {
      tr.setSelection(caretInCell(tr.doc, cellPos(tableAt(tr.doc, tablePos)!, 0, to), "end"))
      dispatch(structural(tr))
    }
    return true
  }
}

/**
 * Runs `edit` on a plugin-free copy of the document and swaps the resulting
 * table in with one replace step. Undoing that step restores the original
 * table and row nodes, and with them their cached source bytes; per-cell
 * steps would undo into rebuilt rows that regenerate. The selection is mapped
 * through the edit. Returns null when `edit` declines.
 */
function replaceTable(state: EditorState, tablePos: number, edit: (scratch: EditorState) => Transaction | null,
  attrs?: Record<string, unknown>): Transaction | null {
  const original = state.doc.nodeAt(tablePos)!
  const result = edit(EditorState.create({schema: state.schema, doc: state.doc, selection: state.selection}))
  if (!result) return null
  let next = result.doc.nodeAt(tablePos)!
  if (attrs) next = next.type.create({...next.attrs, ...attrs}, next.content, next.marks)
  const tr = state.tr.replaceWith(tablePos, tablePos + original.nodeSize, next)
  return tr.setSelection(result.selection.getBookmark().resolve(tr.doc))
}

/** Set a column's alignment on every cell, header included, so the delimiter row follows. */
export function setColumnAlign(tablePos: number, col: number, align: Align): Command {
  return (state, dispatch) => {
    const table = tableAt(state.doc, tablePos)
    if (!table || isFrontmatter(table.node) || col < 0 || col >= table.map.width) return false
    if (table.node.child(0).child(col).attrs.align === align) return false
    if (dispatch) {
      const tr = replaceTable(state, tablePos, (scratch) => {
        const cells = scratch.tr
        for (let row = 0; row < table.map.height; row += 1) {
          const pos = cellPos(table, row, col)
          if (cells.doc.nodeAt(pos)!.attrs.align !== align) cells.setNodeAttribute(pos, "align", align)
        }
        return cells
      })!
      if (!(tr.selection instanceof TextSelection)) tr.setSelection(caretInCell(tr.doc, cellPos(table, 0, col), "end"))
      dispatch(structural(tr))
    }
    return true
  }
}

function rowStart(table: Node, tablePos: number, index: number): number {
  let pos = tablePos + 1
  for (let row = 0; row < index; row += 1) pos += table.child(row).nodeSize
  return pos
}

function focusCol(state: EditorState, tablePos: number): number {
  const $head = state.selection.$head
  for (let depth = $head.depth; depth > 0; depth -= 1) {
    if ($head.before(depth) === tablePos) return $head.index(depth + 1)
  }
  return 0
}

const structuralKey = new PluginKey("tableStructural")

/**
 * A structural edit is always its own undo step: without `closeHistory`,
 * prosemirror-history merges edits closer than `newGroupDelay` (500 ms).
 */
export function structural(tr: Transaction): Transaction {
  // Shape corrections join this step instead of an appended one after the group closes.
  return closeHistory(normalizeTables(tr).setMeta(structuralKey, true).scrollIntoView())
}

/**
 * Closes the history group after a structural edit too, so typing that
 * follows within `newGroupDelay` is not undone together with it. The appended
 * transaction has no steps; it only resets history's grouping.
 */
export function structuralHistoryBoundary(): Plugin {
  return new Plugin({
    key: structuralKey,
    appendTransaction: (transactions, _old, state) => (
      transactions.some((tr) => tr.getMeta(structuralKey)) ? closeHistory(state.tr) : null
    ),
  })
}
