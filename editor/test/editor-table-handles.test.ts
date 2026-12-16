import assert from "node:assert/strict"
import test from "node:test"
import {history, undo, undoDepth} from "prosemirror-history"
import type {Node as ProseMirrorNode} from "prosemirror-model"
import {EditorState, type Command} from "prosemirror-state"
import {tableEditing} from "prosemirror-tables"
import {DragGuard} from "../src/editor/drag-guard.js"
import {edgeScrollSpeed} from "../src/editor/block-drag-geometry.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {serialize} from "../src/editor/serialize.js"
import {tableAt, type TableAt} from "../src/editor/table/cells.js"
import {dropIndex, nearestBoundary, rowDropIndex, spanAt} from "../src/editor/table/drag-geometry.js"
import {gfmTableShape} from "../src/editor/table/normalize.js"
import {addColumnAt, deleteColumnAt, moveColumnAt, moveRowAt, setColumnAlign, structuralHistoryBoundary} from "../src/editor/table/structure.js"

/** Padded rows: a regenerated row would lose its padding, so any rewrite shows. */
const PADDED = "Intro\n\n| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |\n| 5   | 6   |\n\nOutro\n"

function open(source: string) {
  const parsed = parseMarkdown(source)
  let state = EditorState.create({schema, doc: parsed.doc,
    plugins: [history(), structuralHistoryBoundary(), gfmTableShape(), tableEditing({allowTableNodeSelection: true})]})
  return {
    get state() { return state },
    get source() { return serialize(state.doc, parsed.sourceOf, parsed.profile).source },
    get table(): TableAt { return firstTable(state.doc) },
    /** Runs a command as the editor does, appended transactions included. */
    run(command: Command): boolean {
      return command(state, (tr) => { state = state.applyTransaction(tr).state })
    },
    undo() { assert.equal(undo(state, (tr) => { state = state.apply(tr) }), true) },
  }
}

function firstTable(doc: ProseMirrorNode): TableAt {
  let found: TableAt | null = null
  doc.descendants((node, pos) => {
    if (!found && node.type.name === "table") found = tableAt(doc, pos)
    return !found
  })
  assert.ok(found, "no table")
  return found
}

function rows(table: TableAt): ProseMirrorNode[] {
  const result: ProseMirrorNode[] = []
  table.node.forEach((row) => result.push(row))
  return result
}

/** Lines only in `before` and only in `after`, by longest common subsequence. */
function lineDiff(before: string, after: string): {removed: string[]; added: string[]} {
  const a = before.split("\n")
  const b = after.split("\n")
  const lcs = a.map(() => new Array<number>(b.length + 1).fill(0))
  lcs.push(new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const removed: string[] = []
  const added: string[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1
      j += 1
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      removed.push(a[i++])
    } else {
      added.push(b[j++])
    }
  }
  return {removed: [...removed, ...a.slice(i)], added: [...added, ...b.slice(j)]}
}

test("moving a row keeps every row node, so only the moved line changes", () => {
  for (const [from, to] of [[3, 1], [1, 3], [2, 1]]) {
    const e = open(PADDED)
    const before = rows(e.table)
    assert.equal(e.run(moveRowAt(e.table.pos, from, to)), true)
    const after = rows(e.table)
    assert.equal(after[to], before[from], "the moved row is the same node")
    assert.deepEqual(new Set(after), new Set(before), "no row was rebuilt")
    const diff = lineDiff(PADDED, e.source)
    const moved = PADDED.split("\n")[3 + from]
    // One line out, the same line back in (for adjacent rows either one reads as moved).
    assert.equal(diff.removed.length, 1, `${from} -> ${to}`)
    assert.deepEqual(diff.added, diff.removed)
    if (Math.abs(from - to) > 1) assert.deepEqual(diff.removed, [moved])
    assert.equal(e.source.split("\n")[3 + to], moved)
    assert.equal(e.source.split("\n")[3], "| --- | --- |")
  }
})

test("a row move is one undo step and undo restores the exact source", () => {
  const e = open(PADDED)
  assert.equal(e.run(moveRowAt(e.table.pos, 3, 1)), true)
  assert.equal(undoDepth(e.state), 1)
  e.undo()
  assert.equal(e.source, PADDED)
  assert.equal(undoDepth(e.state), 0)
})

test("rows move inside tables nested in a quote or a list item", () => {
  const quoted = "> | a   | b |\n> | --- | - |\n> | 1   | 2 |\n> | 3   | 4 |\n"
  const quote = open(quoted)
  assert.equal(quote.run(moveRowAt(quote.table.pos, 2, 1)), true)
  assert.equal(quote.source, "> | a   | b |\n> | --- | - |\n> | 3   | 4 |\n> | 1   | 2 |\n")
  quote.undo()
  assert.equal(quote.source, quoted)

  const listed = "- item\n\n  | a   | b |\n  | --- | - |\n  | 1   | 2 |\n  | 3   | 4 |\n"
  const list = open(listed)
  assert.equal(list.run(moveRowAt(list.table.pos, 1, 2)), true)
  assert.equal(list.source, "- item\n\n  | a   | b |\n  | --- | - |\n  | 3   | 4 |\n  | 1   | 2 |\n")
  list.undo()
  assert.equal(list.source, listed)
})

test("the header row is pinned: it never moves and no row moves above it", () => {
  const e = open(PADDED)
  const pos = e.table.pos
  assert.equal(moveRowAt(pos, 0, 1)(e.state), false)
  assert.equal(moveRowAt(pos, 2, 0)(e.state), false)
  assert.equal(moveRowAt(pos, 1, 1)(e.state), false)
  assert.equal(moveRowAt(pos, 1, 4)(e.state), false)
  assert.equal(moveRowAt(pos + 1, 1, 2)(e.state), false, "not a table position")
})

test("a column move carries its alignment and undoes to the exact source", () => {
  const source = "| L | C | R |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |\n"
  const e = open(source)
  assert.equal(e.run(moveColumnAt(e.table.pos, 0, 2)), true)
  assert.equal(e.source, "| C | R | L |\n| :-: | --: | :-- |\n| 2 | 3 | 1 |\n")
  assert.equal(undoDepth(e.state), 1)
  e.undo()
  assert.equal(e.source, source)
  assert.equal(e.run(moveColumnAt(e.table.pos, 2, 1)), true)
  assert.equal(e.source, "| L | R | C |\n| :-- | --: | :-: |\n| 1 | 3 | 2 |\n")
  assert.equal(moveColumnAt(e.table.pos, 1, 1)(e.state), false)
  assert.equal(moveColumnAt(e.table.pos, 0, 3)(e.state), false)
})

test("a column move works while the caret is in another table", () => {
  const e = open("| a | b |\n| - | - |\n\n| x | y |\n| - | - |\n| 1 | 2 |\n")
  let second = 0
  e.state.doc.forEach((node, offset) => { if (node.type.name === "table") second = offset })
  assert.equal(e.run(moveColumnAt(second, 0, 1)), true)
  assert.equal(e.source, "| a | b |\n| - | - |\n\n| y | x |\n| --- | --- |\n| 2 | 1 |\n")
})

test("undoing a column edit restores a padded table byte for byte", () => {
  const source = "Intro\n\n| a   | b |\n| --- | - |\n| 1   | 2 |\n| 3   | 4 |\n\nOutro\n"
  const edits: [string, (pos: number) => Command][] = [
    ["align", (pos) => setColumnAlign(pos, 0, "right")],
    ["add column", (pos) => addColumnAt(pos, 1)],
    ["delete column", (pos) => deleteColumnAt(pos, 1)],
    ["move column", (pos) => moveColumnAt(pos, 0, 1)],
  ]
  for (const [name, edit] of edits) {
    const e = open(source)
    const before = rows(e.table)
    assert.equal(e.run(edit(e.table.pos)), true, name)
    assert.notEqual(e.source, source, name)
    e.undo()
    assert.equal(e.source, source, name)
    assert.ok(rows(e.table).every((row, index) => row === before[index]), `${name}: undo restores the original row nodes`)
  }
})

test("a column move regenerates the delimiter even when the alignments read the same", () => {
  const e = open("| a | bbb |\n| - | ------ |\n| 1 | 2 |\n")
  assert.equal(e.run(moveColumnAt(e.table.pos, 0, 1)), true)
  assert.equal(e.source, "| bbb | a |\n| --- | --- |\n| 2 | 1 |\n")
})

test("setting a column's alignment rewrites the delimiter and survives the shape normalizer", () => {
  const source = "| a | b |\n| --- | --- |\n| 1 | 2 |\n"
  const e = open(source)
  assert.equal(e.run(setColumnAlign(e.table.pos, 1, "right")), true)
  assert.equal(e.source, "| a | b |\n| --- | --: |\n| 1 | 2 |\n")
  e.table.node.forEach((row) => assert.equal(row.child(1).attrs.align, "right"))
  assert.equal(e.run(setColumnAlign(e.table.pos, 0, "center")), true)
  assert.equal(e.source, "| a | b |\n| :-: | --: |\n| 1 | 2 |\n")
  assert.equal(setColumnAlign(e.table.pos, 0, "center")(e.state), false, "no-op")
  assert.equal(e.run(setColumnAlign(e.table.pos, 1, null)), true)
  assert.equal(e.run(setColumnAlign(e.table.pos, 0, "left")), true)
  assert.equal(e.source, "| a | b |\n| :-- | --- |\n| 1 | 2 |\n")
  assert.equal(undoDepth(e.state), 4)
  for (let step = 0; step < 4; step += 1) e.undo()
  assert.equal(e.source, source)
})

test("drop geometry picks the nearest boundary and rejects no-op or pinned drops", () => {
  const edges = [0, 30, 60, 90]
  assert.equal(nearestBoundary(edges, 50), 2)
  assert.equal(nearestBoundary(edges, -40), 0)
  assert.equal(nearestBoundary(edges, 400), 3)
  assert.equal(spanAt([0, 30, 60], 45), 1)
  assert.equal(spanAt([0, 30, 60], -5), 0)
  assert.equal(spanAt([0, 30, 60], 900), 2)
  assert.equal(dropIndex(1, 1), null)
  assert.equal(dropIndex(1, 2), null)
  assert.equal(dropIndex(1, 3), 2)
  assert.equal(dropIndex(2, 0), 0)
  assert.equal(rowDropIndex(2, 0), null)
  assert.equal(rowDropIndex(0, 2), null)
  assert.equal(rowDropIndex(2, 1), 1)
  assert.equal(rowDropIndex(1, 3), 2)
})

test("edge auto-scroll speeds up toward either edge and stops outside", () => {
  assert.equal(edgeScrollSpeed(500, 0, 1000), 0)
  assert.ok(edgeScrollSpeed(990, 0, 1000) > edgeScrollSpeed(960, 0, 1000))
  assert.ok(edgeScrollSpeed(10, 0, 1000) < 0)
  assert.equal(edgeScrollSpeed(-5, 0, 1000), 0)
})

function escape(): Event {
  return Object.assign(new Event("keydown", {cancelable: true}), {key: "Escape"})
}

test("the drag guard allows one drag at a time", () => {
  const guard = new DragGuard(new EventTarget())
  const block = {cancel() {}}
  const row = {cancel() {}}
  assert.equal(guard.claim(block), true)
  assert.equal(guard.claim(block), true, "re-claiming is idempotent")
  assert.equal(guard.claim(row), false)
  guard.release(row)
  assert.equal(guard.active, block, "only the owner releases")
  guard.release(block)
  assert.equal(guard.claim(row), true)
  guard.destroy()
})

test("Escape and blur cancel only the active drag; Escape stops before the editor", () => {
  const target = new EventTarget()
  const guard = new DragGuard(target)
  const cancelled: string[] = []
  const block = {cancel: () => { cancelled.push("block"); guard.release(block) }}
  const row = {cancel: () => { cancelled.push("row"); guard.release(row) }}
  let reachedEditor = 0
  target.addEventListener("keydown", () => { reachedEditor += 1 })

  const idle = escape()
  target.dispatchEvent(idle)
  assert.equal(reachedEditor, 1, "without a drag Escape reaches the editor")
  assert.equal(idle.defaultPrevented, false)

  guard.claim(row)
  const during = escape()
  target.dispatchEvent(during)
  assert.deepEqual(cancelled, ["row"])
  assert.equal(during.defaultPrevented, true)
  assert.equal(reachedEditor, 1, "Escape during a drag never reaches the editor")

  guard.claim(block)
  target.dispatchEvent(new Event("blur"))
  assert.deepEqual(cancelled, ["row", "block"])
  assert.equal(guard.active, null)
  guard.destroy()
  guard.claim(row)
  target.dispatchEvent(escape())
  assert.deepEqual(cancelled, ["row", "block"], "destroyed guards stop listening")
})
