/**
 * Placement of table handles (the wrapper reserves no space). Controls straddle
 * the table's left and top borders: `inset` px of a control lie inside the
 * table, over the cell's border and padding only, and the rest outside, so the
 * gutter slot left of the text column stays free for the table's block handle.
 * All values share one coordinate space (the overlay's content coordinates).
 */

export interface Span {start: number; size: number}

/** Border and padding before cell text: left 1 + 10, top 1 + 6. Mirrors browser.css `.wysiwyg-editor .tableWrapper :is(td, th)` (`padding: 6px 10px; border: 1px`); keep them in step. */
export const CELL_INSET = {left: 11, top: 7} as const

/**
 * Start of a control of `size` straddling the border at `edge` with `inset`
 * inside it, never before `min` (the scrollport edge, where the gutter is
 * narrower than the outside part).
 */
export function straddle(edge: number, size: number, inset: number, min = -Infinity): number {
  return Math.max(min, edge + inset - size)
}

/**
 * Right edge of the table's block handle: `gap` left of the border, but never
 * before the scrollport edge (block-drag.ts clamps it there too).
 */
export function gripRight(tableLeft: number, gripSize: number, gap: number, scrollportLeft: number): number {
  return Math.max(scrollportLeft, tableLeft - gripSize - gap) + gripSize
}

/**
 * Centred on its row, but kept within the table's height when the table can
 * hold the control, so it does not reach the gutter of the blocks around the
 * table (their handles live there). A table shorter than the control gets it
 * at its top.
 */
export function rowBarTop(row: Span, barHeight: number, table: Span): number {
  const centred = row.start + (row.size - barHeight) / 2
  if (table.size < barHeight) return table.start
  return Math.min(Math.max(centred, table.start), table.start + table.size - barHeight)
}
