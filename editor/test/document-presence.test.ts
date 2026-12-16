import assert from "node:assert/strict"
import test from "node:test"
import {history, undo} from "prosemirror-history"
import {EditorState} from "prosemirror-state"
import type {MarkdownSurface} from "../src/editor/surface.js"
import {DocumentPresence, READ_COMPLETION_TTL_MS, documentPresencePlugin, presenceRange, presenceDecorations} from "../src/agent-collaboration/document-presence.js"
import {parseMarkdown} from "../src/editor/parse.js"
import type {HookEventV1} from "../src/agent-collaboration/activity.js"
const event: HookEventV1 = {schemaVersion: 1, nativeSessionId: "s", nativeSequence: 1, receivedAt: "2026-10-04T00:00:00Z", providerEvent: "PreToolUse", toolName: "Read", phase: "pre", pathState: "inside", relativePath: "one.md"}
const source = "# Title\n\nFirst paragraph\n\nSecond paragraph\n"
test("Read ranges require clean source and missing limit means remainder", () => {
  assert.deepEqual(presenceRange({...event, readOffset: 3, readLimit: 1}, source, true), {start: 9, end: 25})
  assert.deepEqual(presenceRange({...event, readOffset: 3}, source, true), {start: 9, end: source.length})
  assert.equal(presenceRange({...event, readOffset: 3}, source, false), null)
  assert.equal(presenceRange({...event, readOffset: 90}, source, true), null)
})
test("Edit matches unique text and failures use old passage", () => {
  const edit = {...event, toolName: "Edit", editOldText: "First", editNewText: "Second"}
  assert.deepEqual(presenceRange(edit, source, true), {start: 9, end: 14})
  assert.deepEqual(presenceRange({...edit, phase: "failure"}, source, true), {start: 9, end: 14})
  assert.deepEqual(presenceRange({...edit, phase: "success"}, source, true), {start: 26, end: 32})
  assert.equal(presenceRange({...edit, editOldText: "paragraph"}, source, true), null)
  assert.equal(presenceRange(edit, source, false), null)
})
test("decorations only cover matching blocks and mutations clear presence", () => {
  const parsed = parseMarkdown(source)
  const decorations = presenceDecorations(parsed.doc, source, {start: 9, end: 14}, "Claude: editing")
  assert.equal(decorations.find().length, 2)
  const state = EditorState.create({doc: parsed.doc, plugins: [history(), documentPresencePlugin]})
  const marked = state.apply(state.tr.setMeta(documentPresencePlugin.spec.key!, decorations).setMeta("addToHistory", false))
  assert.ok(marked.doc.eq(state.doc))
  assert.deepEqual(marked.selection.toJSON(), state.selection.toJSON())
  assert.equal(undo(marked), false)
  assert.equal(documentPresencePlugin.getState(marked)?.find().length, 2)
  const changed = marked.apply(marked.tr.insertText("human", 2))
  assert.equal(documentPresencePlugin.getState(changed)?.find().length, 0)
})

test("completed Edit rederives after clean replacement but clears on navigation and session exit", async () => {
  let text = source
  let state = EditorState.create({doc: parseMarkdown(text).doc, plugins: [documentPresencePlugin]})
  const fake = {
    revision: 0, lastDiskReplacementRevision: -1,
    get source() {return text},
    view: {
      isDestroyed: false,
      get state() {return state},
      dispatch(transaction: Parameters<typeof state.apply>[0]) {state = state.apply(transaction)},
    },
  }
  let visible = true
  const controller = new DocumentPresence(() => visible ? {
    surface: fake as unknown as MarkdownSurface, repositoryId: "repo", relativePath: "one.md", clean: true,
  } : null)
  const completed = {...event, toolName: "Edit", phase: "success" as const, editNewText: "Second paragraph"}
  controller.apply(completed, "repo")
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 4)
  text = source.replace("First paragraph", "Second paragraph")
  fake.revision = 1
  fake.lastDiskReplacementRevision = 1
  state = EditorState.create({doc: parseMarkdown(text).doc, plugins: [documentPresencePlugin]})
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 4)
  text = "# Title\n\nSecond paragraph\n\nThird paragraph\n"
  fake.revision = 2
  fake.lastDiskReplacementRevision = 2
  state = EditorState.create({doc: parseMarkdown(text).doc, plugins: [documentPresencePlugin]})
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 2)
  visible = false
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 0)
  visible = true
  controller.apply(completed, "repo")
  controller.clearSession("s")
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 0)
  controller.apply(completed, "repo")
  fake.revision = 3
  // A clean local replacement is not evidence of the agent's disk edit.
  state = EditorState.create({doc: parseMarkdown(text).doc, plugins: [documentPresencePlugin]})
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 0)
})

test("Write, blank-only ranges and mismatched projections fall back to document blocks", () => {
  const parsed = parseMarkdown(source)
  assert.equal(presenceRange({...event, toolName: "Write"}, source, true), null)
  assert.equal(presenceDecorations(parsed.doc, source, null, "Claude: writing · whole document").find().length, 4)
  assert.equal(presenceDecorations(parsed.doc, source, {start: 8, end: 9}, "Claude: reading").find().length, 4)
  const different = parseMarkdown("# Other\n\nOther paragraph\n\nFinal paragraph\n").doc
  assert.equal(presenceDecorations(different, source, {start: 9, end: 14}, "Claude: editing").find().length, 4)
})

test("fast Read completion remains visible beyond three seconds for ranged and whole-file reads", t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 0})
  for (const readRange of [{readOffset: 3, readLimit: 1}, {}]) {
    let state = EditorState.create({doc: parseMarkdown(source).doc, plugins: [documentPresencePlugin]})
    const fake = {
      source, revision: 0, lastDiskReplacementRevision: -1,
      view: {isDestroyed: false, get state() {return state}, dispatch(transaction: Parameters<typeof state.apply>[0]) {state = state.apply(transaction)}},
    }
    let visible = true
    const controller = new DocumentPresence(() => visible ? {
      surface: fake as unknown as MarkdownSurface, repositoryId: "repo", relativePath: "one.md", clean: true,
    } : null)
    controller.apply({...event, ...readRange}, "repo")
    controller.apply({...event, ...readRange, phase: "success"}, "repo")
    const count = "readOffset" in readRange ? 2 : 4
    assert.equal(documentPresencePlugin.getState(state)?.find().length, count)
    t.mock.timers.tick(3_500)
    assert.equal(documentPresencePlugin.getState(state)?.find().length, count)
    visible = false
    t.mock.timers.tick(101)
    assert.equal(documentPresencePlugin.getState(state)?.find().length, 0)
    visible = true
    controller.apply({...event, ...readRange, phase: "success"}, "repo")
    t.mock.timers.tick(READ_COMPLETION_TTL_MS + 1)
    assert.equal(documentPresencePlugin.getState(state)?.find().length, 0)
    controller.clear()
  }
})
test("recent Read does not reapply stale ranges after source replacement", t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 0})
  let state = EditorState.create({doc: parseMarkdown(source).doc, plugins: [documentPresencePlugin]})
  const fake = {
    source, revision: 0, lastDiskReplacementRevision: -1,
    view: {isDestroyed: false, get state() {return state}, dispatch(transaction: Parameters<typeof state.apply>[0]) {state = state.apply(transaction)}},
  }
  const controller = new DocumentPresence(() => ({surface: fake as unknown as MarkdownSurface, repositoryId: "repo", relativePath: "one.md", clean: true}))
  controller.apply({...event, phase: "success", readOffset: 3, readLimit: 1}, "repo")
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 2)
  fake.revision = 1
  fake.lastDiskReplacementRevision = 1
  state = EditorState.create({doc: parseMarkdown("# Replaced\n").doc, plugins: [documentPresencePlugin]})
  t.mock.timers.tick(101)
  assert.equal(documentPresencePlugin.getState(state)?.find().length, 0)
  controller.clear()
})
