import type {Node} from "prosemirror-model"
import {Plugin, type Transaction} from "prosemirror-state"
import {isTable} from "./cells.js"
import {isFrontmatter} from "../frontmatter/source.js"

/**
 * Keeps every table in the GFM shape the serializer writes: the first row is
 * the only header row, and each cell takes its header cell's alignment (the
 * delimiter row). prosemirror-tables' `fixTables` makes pasted tables
 * rectangular but keeps pasted cell types and alignments, so a pasted header
 * column or a cell copied from another column would render differently from
 * what is saved. Only node markup changes, so positions never shift. Parsed
 * tables are already in this shape and are left untouched.
 */
export function normalizeTables(tr: Transaction): Transaction {
  tr.doc.descendants((node, pos) => {
    if (isTable(node)) normalizeTable(tr, node, pos)
    return !isTable(node) && !node.isTextblock
  })
  return tr
}

function normalizeTable(tr: Transaction, table: Node, tablePos: number): void {
  if (isFrontmatter(table)) return
  const {table_cell: cell, table_header: header} = table.type.schema.nodes
  const aligns: unknown[] = []
  table.firstChild?.forEach((node) => aligns.push(node.attrs.align ?? null))
  let rowPos = tablePos + 1
  table.forEach((row, _offset, rowIndex) => {
    row.forEach((node, offset, col) => {
      const type = rowIndex === 0 ? header : cell
      const align = aligns[col] ?? null
      if (node.type !== type || node.attrs.align !== align) tr.setNodeMarkup(rowPos + 1 + offset, type, {...node.attrs, align})
    })
    rowPos += row.nodeSize
  })
}

/** Appended transactions loop until quiet, so this also sees the cells `fixTables` adds. */
export function gfmTableShape(): Plugin {
  return new Plugin({
    appendTransaction(transactions, _old, state) {
      if (!transactions.some((tr) => tr.docChanged)) return null
      const tr = normalizeTables(state.tr)
      return tr.docChanged ? tr : null
    },
  })
}
