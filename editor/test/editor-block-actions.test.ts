import assert from "node:assert/strict"
import test from "node:test"
import {history, redo, undo} from "prosemirror-history"
import {EditorState, TextSelection} from "prosemirror-state"
import {BlockActions} from "../src/editor/block-actions.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {serialize} from "../src/editor/serialize.js"

function editor(source: string) {
  const parsed = parseMarkdown(source)
  let state = EditorState.create({doc: parsed.doc, plugins: [history()]})
  const dispatch = (transaction: typeof state.tr) => {state = state.apply(transaction)}
  const actions = new BlockActions(() => state, dispatch)
  return {actions, dispatch, get state() {return state}, get source() {return serialize(state.doc, parsed.sourceOf, parsed.profile).source},
    target(text: string) {return actions.targets().find((target) => target.kind !== "list" && state.doc.nodeAt(target.position)?.textContent === text)!}}
}

test("move keeps untouched bytes and exact original gaps through undo and redo", () => {
  const source = "# One ###\n\n\nParagraph __two__\n\nThree\n"
  const e = editor(source)
  const one = e.target("One")
  assert.equal(e.actions.move(one.id, {parentId: "document", beforeId: null}), true)
  const moved = e.source
  assert.match(moved, /Paragraph __two__/u)
  assert.match(moved, /# One ###/u)
  assert.equal(undo(e.state, e.dispatch), true)
  assert.equal(e.source, source)
  assert.equal(redo(e.state, e.dispatch), true)
  assert.equal(e.source, moved)
  assert.equal(e.actions.delete(one.id), false)
})

test("parent item carries nested subtree and task state to a compatible list", () => {
  const e = editor("- [x] Parent\n  - Child\n- [ ] Other\n\nDivider\n\n+ [ ] Target\n")
  const parent = e.target("ParentChild")
  const target = e.target("Target")
  assert.equal(e.actions.move(parent.id, {parentId: target.parentId, beforeId: target.id}), true)
  assert.equal(e.source, "- [ ] Other\n\nDivider\n\n+ [x] Parent\n  - Child\n+ [ ] Target\n")
  assert.equal(e.actions.selected()?.kind, "item")
})

test("extracting ordered item keeps order metadata and removes empty nested source lists", () => {
  const e = editor("- Parent\n\n  7) Child\n\nEnd\n")
  const child = e.target("Child")
  assert.equal(e.actions.move(child.id, {parentId: "document", beforeId: null}), true)
  assert.equal(e.source, "- Parent\n\nEnd\n\n7) Child\n")
  assert.equal(e.state.doc.firstChild?.firstChild?.childCount, 1)
})

test("reject stale IDs, list handles, cycles, invalid membership/types, and protected regions", () => {
  const e = editor("---\ntitle: Locked\n---\n\n- Parent\n  - Child\n- Sibling\n\n1. Number\n\n- [x] Task\n\n```md-plugin unknown\npayload\n")
  const parent = e.target("ParentChild")
  const child = e.target("Child")
  const number = e.target("Number")
  const task = e.target("Task")
  const rootList = e.actions.targets().find((target) => target.kind === "list")!
  const frontmatter = e.actions.targets()[0]
  const last = e.actions.targets().at(-1)!
  assert.equal(e.actions.canMove(parent.id, {parentId: child.parentId, beforeId: null}), false)
  assert.equal(e.actions.canMove(parent.id, {parentId: number.parentId, beforeId: null}), false)
  assert.equal(e.actions.canMove(parent.id, {parentId: task.parentId, beforeId: null}), false)
  assert.equal(e.actions.canMove(child.id, {parentId: parent.parentId, beforeId: number.id}), false)
  assert.equal(e.actions.canMove(parent.id, {parentId: "document", beforeId: frontmatter.id}), false)
  assert.equal(e.actions.canMove(parent.id, {parentId: "document", beforeId: null}), false)
  assert.equal(e.actions.canDelete(rootList.id), false)
  assert.equal(e.actions.canDelete(frontmatter.id), false)
  assert.equal(e.actions.canDelete(last.id), false)
  e.dispatch(e.state.tr.insertText("!", child.position + 2))
  assert.equal(e.actions.canDelete(child.id), false)
})

test("deepest selected item deletion is a separate undo event from typing on either side", () => {
  const original = "- Parent\n  - Child\n- Sibling\n"
  const e = editor(original)
  const child = e.target("Child")
  e.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, child.position + 2)))
  assert.equal(e.actions.selected()?.id, child.id)
  e.dispatch(e.state.tr.insertText("A"))
  const typed = e.source
  assert.equal(e.actions.delete(e.actions.selected()!.id), true)
  const deleted = e.source
  assert.doesNotMatch(deleted, /Child/u)
  e.dispatch(e.state.tr.insertText("B"))
  undo(e.state, e.dispatch)
  assert.equal(e.source, deleted)
  undo(e.state, e.dispatch)
  assert.equal(e.source, typed)
  undo(e.state, e.dispatch)
  assert.equal(e.source, original)
})

test("deleting the final block leaves an editable empty document and undoes", () => {
  const e = editor("Only\n")
  assert.equal(e.actions.delete(e.target("Only").id), true)
  assert.equal(e.state.doc.firstChild?.type.name, "paragraph")
  assert.equal(e.state.doc.textContent, "")
  undo(e.state, e.dispatch)
  assert.equal(e.source, "Only\n")
})

test("incomplete normal fences cannot move or accept following blocks", () => {
  const e = editor("Before\n\n```js\nunfinished")
  const first = e.target("Before")
  const fence = e.actions.targets().at(-1)!
  assert.equal(e.actions.canDelete(fence.id), false)
  assert.equal(e.actions.canMove(first.id, {parentId: "document", beforeId: null}), false)
})


test("move preserves a text range and reorders items within an existing mixed list", () => {
  const e = editor("- [x] Task\n- Plain\n")
  const task = e.target("Task")
  e.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, task.position + 2, task.position + 4)))
  const destination = e.actions.adjacent(task.id, "down")!
  assert.equal(e.actions.move(task.id, destination), true)
  assert.equal(e.source, "- Plain\n- [x] Task\n")
  assert.equal(e.state.doc.textBetween(e.state.selection.from, e.state.selection.to), "Ta")
  undo(e.state, e.dispatch)
  assert.equal(e.state.selection.from, task.position + 2)
  assert.equal(e.state.selection.to, task.position + 4)
})

test("outside moves remain list syntax and adjacent Markdown-compatible containers coalesce", () => {
  const e = editor("- One\n- Two\n\nDivider\n")
  const one = e.target("One")
  assert.equal(e.actions.move(one.id, {parentId: "document", beforeId: e.target("Divider").id}), true)
  assert.equal(e.source, "- Two\n- One\n\nDivider\n")
  assert.equal(e.state.doc.childCount, 2)
  assert.equal(parseMarkdown(e.source).doc.eq(e.state.doc), true)
})
