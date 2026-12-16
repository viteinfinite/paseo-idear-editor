import assert from "node:assert/strict"
import test from "node:test"
import {history, undo} from "prosemirror-history"
import {EditorState, NodeSelection, TextSelection} from "prosemirror-state"
import {BlockActions} from "../src/editor/block-actions.js"
import {blockHandleClearHeight, blockHandleRail, dropBoundaries, edgeScrollSpeed, measureDropRows, selectDropIntent, type DropRow} from "../src/editor/block-drag-geometry.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {serialize} from "../src/editor/serialize.js"

const destination = (parentId: string) => ({parentId, beforeId: null})

test("Y selects one full-width structural row; X chooses absolute lanes and clamps", () => {
  const rows: DropRow[] = [
    {y: 100, lanes: [{left: 40, destination: destination("document")}, {left: 90, destination: destination("list")}, {left: 150, destination: destination("nested")}]},
    {y: 200, lanes: [{left: 250, destination: destination("other")}]},
  ]
  for (const x of [-1000, 40, 100, 9999]) assert.equal(selectDropIntent(rows, x, 149)?.y, 100)
  assert.equal(selectDropIntent(rows, -1000, 149)?.destination?.parentId, "document")
  assert.equal(selectDropIntent(rows, 149, 149)?.destination?.parentId, "list")
  assert.equal(selectDropIntent(rows, 150, 149)?.destination?.parentId, "nested")
  assert.equal(selectDropIntent(rows, 9999, 149)?.destination?.parentId, "nested")
  assert.equal(selectDropIntent(rows, 1, 150)?.y, 100)
  assert.equal(selectDropIntent(rows, 1, 151)?.y, 200)
  assert.equal(selectDropIntent([], 1, 1), null)
})

test("measured final-child and ancestor edges share a row, but continuation content keeps a later row", () => {
  const boundaries = [
    {destination: destination("parent-list"), edgeId: "parent", edge: "bottom" as const, laneId: "parent"},
    {destination: destination("child-list"), edgeId: "child", edge: "bottom" as const, laneId: "child"},
  ]
  const measurements = new Map([
    ["parent", {top: 10, bottom: 80, left: 60}], ["child", {top: 50, bottom: 80, left: 100}],
  ])
  assert.equal(measureDropRows(boundaries, measurements, 20).length, 1)
  assert.equal(selectDropIntent(measureDropRows(boundaries, measurements, 20), 999, 80)?.destination?.parentId, "child-list")
  measurements.set("parent", {top: 10, bottom: 120, left: 60})
  assert.deepEqual(measureDropRows(boundaries, measurements, 20).map(row => row.y), [80, 120])
})

test("scroll ramps at visible edges, stops outside, and has a stationary centre", () => {
  assert.equal(edgeScrollSpeed(99, 100, 500), 0)
  assert.equal(edgeScrollSpeed(501, 100, 500), 0)
  assert.equal(edgeScrollSpeed(300, 100, 500), 0)
  assert.equal(edgeScrollSpeed(100, 100, 500), -540)
  assert.equal(edgeScrollSpeed(500, 100, 500), 540)
  assert.equal(edgeScrollSpeed(460, 100, 500), 135)
})

test("drag boundary snapshot filters API-invalid lists, carries subtree, and moves as one undo action", () => {
  const original = "- [x] Parent\n  - Child\n- [ ] Other\n\nDivider\n\n+ [ ] Target\n\n1) Number\n"
  const parsed = parseMarkdown(original)
  let state = EditorState.create({doc: parsed.doc, plugins: [history()]})
  const dispatch = (tr: typeof state.tr) => { state = state.apply(tr) }
  const actions = new BlockActions(() => state, dispatch)
  const targets = actions.targets()
  const find = (text: string) => targets.find(target => target.kind !== "list" && state.doc.nodeAt(target.position)?.textContent === text)!
  const source = find("ParentChild")
  const child = find("Child")
  const number = find("Number")
  const target = find("Target")
  const calls = new Map<string, number>()
  const boundaries = dropBoundaries(targets, source.id, (id, dest) => {
    const key = JSON.stringify(dest)
    calls.set(key, (calls.get(key) ?? 0) + 1)
    return actions.canMove(id, dest)
  })
  assert.ok(boundaries.length)
  assert.ok([...calls.values()].every(count => count === 1))
  assert.ok(boundaries.every(boundary => boundary.destination?.parentId !== child.parentId && boundary.destination?.parentId !== number.parentId))
  const drop = boundaries.find(boundary => boundary.destination?.parentId === target.parentId && boundary.destination?.beforeId === target.id)!
  assert.ok(drop?.destination)
  assert.equal(actions.move(source.id, drop.destination), true)
  assert.match(serialize(state.doc, parsed.sourceOf, parsed.profile).source, /\+ \[x\] Parent\n  - Child\n\+ \[ \] Target/u)
  assert.equal(undo(state, dispatch), true)
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, original)
  assert.equal(actions.move(source.id, drop.destination!), false, "revision IDs are invalid after a document change")
})

test("pressing the handle without moving selects the source's own slot, never a neighbour", () => {
  const parsed = parseMarkdown("# Title\n\nFirst\n\nSecond\n\nThird\n")
  const state = EditorState.create({doc: parsed.doc})
  const actions = new BlockActions(() => state, () => assert.fail("no move expected"))
  const targets = actions.targets()
  const source = targets.find(target => state.doc.nodeAt(target.position)?.textContent === "Second")!
  const boundaries = dropBoundaries(targets, source.id, (id, dest) => actions.canMove(id, dest))
  // 40px blocks with 20px gaps: pressing mid-source is 20px from its own edges, 40px from neighbours'.
  const measurements = new Map(targets.map((target, index) => [target.id, {top: index * 60, bottom: index * 60 + 40, left: 20}]))
  const index = targets.indexOf(source)
  const rows = measureDropRows(boundaries, measurements, 20)
  for (const y of [index * 60, index * 60 + 20, index * 60 + 40]) assert.equal(selectDropIntent(rows, 30, y)?.destination, null)
  assert.notEqual(selectDropIntent(rows, 30, index * 60 - 50)?.destination, null, "nearer the previous block, it is a real drop")
})


test("node selections own their selected block at an adjacent sibling boundary, while cross-block ranges own none", () => {
  const parsed = parseMarkdown("Alpha\n\n---\n\nBeta\n")
  let state = EditorState.create({doc: parsed.doc})
  const actions = new BlockActions(() => state, tr => {state = state.apply(tr)})
  const targets = actions.targets()
  const rule = targets.find(target => state.doc.nodeAt(target.position)?.type.name === "horizontal_rule")!
  const beta = targets.find(target => state.doc.nodeAt(target.position)?.textContent === "Beta")!
  assert.equal(rule.end, beta.position)
  state = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, rule.position)))
  assert.equal(actions.selected()?.id, rule.id)
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, targets[0].position + 1, beta.position + 2)))
  assert.equal(actions.selected(), null)
})


test("structural rails align peers, indent nested levels uniformly, and keep a content gap", () => {
  assert.equal(blockHandleRail(20, 0), 16)
  assert.equal(blockHandleRail(20, 1), 48)
  assert.equal(blockHandleRail(20, 2), 80)
  assert.equal(blockHandleRail(112, 0), 108)
  assert.equal(blockHandleRail(112, 2) - blockHandleRail(112, 1), 32)
})


test("a nested grip shortens symmetrically to leave the parent checkbox clear", () => {
  const parentCheckbox = {left: 24, right: 68, top: 400, bottom: 444}
  const height = blockHandleClearHeight(459, 44, 28, 48, [parentCheckbox])
  assert.equal(height, 22)
  assert.equal(459 - height / 2 - parentCheckbox.bottom, 4)
  assert.equal(blockHandleClearHeight(459, 44, 0, 16, [parentCheckbox]), 44)
  assert.equal(blockHandleClearHeight(459, 44, 28, 48, [{...parentCheckbox, top: 470, bottom: 514}]), 14)
})
