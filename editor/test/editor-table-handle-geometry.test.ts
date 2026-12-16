import assert from "node:assert/strict"
import test from "node:test"
import {BLOCK_HANDLE_GAP, blockHandleSize} from "../src/editor/block-drag-geometry.js"
import {CELL_INSET, gripRight, rowBarTop, straddle} from "../src/editor/table/handle-geometry.js"

test("a shared structural rail keeps a four-pixel gap beside the row controls", () => {
  const right = gripRight(112, blockHandleSize(false), BLOCK_HANDLE_GAP, 0)
  assert.equal(right, 108)
  assert.equal(straddle(112, CELL_INSET.left + BLOCK_HANDLE_GAP, CELL_INSET.left), right)
})

test("a table handle straddles the border with only the cell's border and padding inside", () => {
  // Desktop row bar: four pixels outside the border, eleven inside its padding.
  assert.equal(straddle(112, 15, CELL_INSET.left), 108)
  assert.equal(straddle(112, 15, CELL_INSET.left) + 15, 112 + CELL_INSET.left)
  // Column bar, 22px tall, on a table top at y=240: 15px above, 7px over the header's top padding.
  assert.equal(straddle(240, 22, CELL_INSET.top), 225)
  // Touch pill (26px wide) at a 48px gutter: x 33..59, clear of the block handle icon (12..32).
  assert.equal(straddle(48, 26, CELL_INSET.left), 33)
  // A table scrolled sideways shows cell text at its edge: with no inset the bar stays outside.
  assert.equal(straddle(112, 22, 0) + 22, 112)
  // Never before the scrollport edge.
  assert.equal(straddle(5, 26, CELL_INSET.left, 0), 0)
})

test("the row handle centres on its row but stays within a table that can hold it", () => {
  const table = {start: 100, size: 200}
  // A middle row: centred.
  assert.equal(rowBarTop({start: 180, size: 40}, 80, table), 160)
  // The header row: centring would reach above the table.
  assert.equal(rowBarTop({start: 100, size: 40}, 80, table), 100)
  // The last row: centring would reach below the table.
  assert.equal(rowBarTop({start: 260, size: 40}, 80, table), 220)
  // A table shorter than the bar: the bar starts at its top.
  assert.equal(rowBarTop({start: 140, size: 30}, 80, {start: 100, size: 60}), 100)
})
