import type {Node, ResolvedPos} from "prosemirror-model"
import {TextSelection, type EditorState} from "prosemirror-state"
import {CellSelection, TableMap, cellAround, type TableRect} from "prosemirror-tables"

export interface TableAt {
  node: Node
  /** Position directly before the table node. */
  pos: number
  map: TableMap
}

export interface CellAt extends TableAt {
  row: number
  col: number
  /** Position directly before the cell node. */
  cellPos: number
}

export function isCell(node: Node | null | undefined): boolean {
  const role = node?.type.spec.tableRole
  return role === "cell" || role === "header_cell"
}

export function isTable(node: Node | null | undefined): boolean {
  return node?.type.spec.tableRole === "table"
}

export function tableAt(doc: Node, pos: number): TableAt | null {
  const node = doc.nodeAt(pos)
  return isTable(node) ? {node: node!, pos, map: TableMap.get(node!)} : null
}

export function cellAtResolved($pos: ResolvedPos): CellAt | null {
  const $cell = cellAround($pos)
  if (!$cell) return null
  const table = tableAt($cell.doc, $cell.before(-1))
  if (!table) return null
  const rect = table.map.findCell($cell.pos - table.pos - 1)
  return {...table, row: rect.top, col: rect.left, cellPos: $cell.pos}
}

/** The cell holding the caret, or the head cell of a CellSelection. */
export function selectedCell(state: EditorState): CellAt | null {
  const selection = state.selection
  if (selection instanceof CellSelection) return cellAtResolved(state.doc.resolve(selection.$headCell.pos + 1))
  if (!isCell(selection.$head.parent)) return null
  return cellAtResolved(selection.$head)
}

export function cellPos(table: TableAt, row: number, col: number): number {
  return table.pos + 1 + table.map.positionAt(row, col, table.node)
}

/** A caret at the start or end of a cell's inline content. */
export function caretInCell(doc: Node, cellPosition: number, side: "start" | "end" = "start"): TextSelection {
  const cell = doc.nodeAt(cellPosition)!
  return TextSelection.create(doc, side === "start" ? cellPosition + 1 : cellPosition + cell.nodeSize - 1)
}

export function tableRect(table: TableAt): TableRect {
  return {left: 0, top: 0, right: table.map.width, bottom: table.map.height,
    tableStart: table.pos + 1, map: table.map, table: table.node}
}
