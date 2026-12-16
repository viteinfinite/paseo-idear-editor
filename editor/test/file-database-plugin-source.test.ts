import {EditorState} from "prosemirror-state"
import {history, undo, redo, closeHistory} from "prosemirror-history"
import {parseMarkdown} from "../src/editor/parse.js"
import {serialize} from "../src/editor/serialize.js"
import {inheritPluginBodyProjection} from "../src/editor/plugin-body-patch.js"
import {fileDatabaseViewPlugin} from "../src/plugins/file-database-view.js"
import assert from "node:assert/strict"
import test from "node:test"
import {patchDatabasePluginSource} from "../src/file-database/plugin-source.js"
import {databaseViewData} from "../src/file-database/data.js"
import type {FileDatabaseApi} from "../src/file-database-api.js"

test("presentation and reference patches change only the exact JSON body and preserve CRLF fences", () => {
  const raw = '~~~~md-plugin file-db-view.v1\r\n{ "database": "../content", "view": "list", "title": "Work" }\r\n~~~~~\r\n'
  const changed = patchDatabasePluginSource(raw, {view: "kanban"})
  assert.equal(changed.raw, '~~~~md-plugin file-db-view.v1\r\n{\r\n  "database": "../content",\r\n  "view": "kanban",\r\n  "title": "Work"\r\n}\r\n~~~~~\r\n')
  assert.equal(JSON.parse(changed.body).database, "../content")
  const repaired = patchDatabasePluginSource('```md-plugin file-db-view.v1\n{"database":"./missing","view":"list"}\n```\n', {database: "./content"})
  assert.equal(JSON.parse(repaired.body).database, "./content")
  assert.throws(() => patchDatabasePluginSource('```md-plugin file-db-view.v1\n{"database":"./content","view":"list"}', {view: "kanban"}), /cannot be edited/)
})

test("successful and failed record writes invalidate only peers of the same workspace/folder, and disposal unsubscribes", async () => {
  const record = {id: "one", title: "One", status: "Draft", channel: "Web", owner: "Maya", due: "", priority: "Low", tags: [], body: "", version: "one"} as const
  const api: FileDatabaseApi = {kind: "tauri", listRecords: async () => [], updateFields: async () => ({...record, tags: []})}
  const target = {repositoryId: "one", directoryPath: "content"}
  const writer = databaseViewData(target, api)
  const peer = databaseViewData(target, api)
  const other = databaseViewData({...target, repositoryId: "two"}, api)
  let changes = 0
  let own = 0
  const unsubscribe = peer.subscribe(() => {changes += 1})
  const unsubscribeOwn = writer.subscribe(() => {own += 1})
  const unsubscribeOther = other.subscribe(() => {throw new Error("wrong workspace")})
  await writer.api.updateFields("one", {status: "Draft"}, "one")
  assert.equal(changes, 1)
  assert.equal(own, 0)
  const failing = databaseViewData(target, {...api, updateFields: async () => {throw new Error("marker removed")}})
  await assert.rejects(failing.api.updateFields("one", {status: "Draft"}, "one"), /marker removed/)
  assert.equal(changes, 2)
  unsubscribe()
  await writer.api.updateFields("one", {status: "Draft"}, "one")
  assert.equal(changes, 2)
  unsubscribeOwn()
  unsubscribeOther()
})


test("atomic plugin projection preserves CRLF and irregular adjacent gaps through presentation edits and undo/redo", () => {
  const first = '~~~md-plugin file-db-view.v1\r\n{"database":"./content","view":"list"}\r\n~~~\r\n'
  const second = '```md-plugin file-db-view.v1\r\n{"database":"./other","view":"kanban"}\r\n```\r\n'
  const source = '# Dashboard\r\n\r\n\r\n' + first + '\r\n\r\n' + second + '\r\nTail __unchanged__.\r\n'
  const parsed = parseMarkdown(source, {plugins: [fileDatabaseViewPlugin]})
  let state = EditorState.create({doc: parsed.doc, plugins: [history()]})
  const original = state.doc.child(1)
  let position = state.doc.child(0).nodeSize
  const patched = patchDatabasePluginSource(original.attrs.raw, {view: "kanban"})
  const dispatch = (transaction: typeof state.tr) => {state = state.apply(transaction)}
  dispatch(closeHistory(state.tr).setNodeMarkup(position, undefined, {...original.attrs, ...patched}))
  inheritPluginBodyProjection(parsed.sourceOf, original, state.doc.nodeAt(position))
  const expected = source.replace(first, patched.raw)
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, expected)
  assert.equal(undo(state, dispatch), true)
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, source)
  assert.equal(redo(state, dispatch), true)
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, expected)
  assert.equal(undo(state, dispatch), true)
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, source)
})

test("grouping patches persist custom field order in the embedded source", () => {
  const raw = '```md-plugin file-db-view.v1\n{"database":"./Content","view":"kanban"}\n```\n'
  const patched = patchDatabasePluginSource(raw, {groupBy: "team", groupOrder: {team: ["Product", "Design", ""]}})
  assert.deepEqual(JSON.parse(patched.body), {database: "./Content", view: "kanban", groupBy: "team", groupOrder: {team: ["Product", "Design", ""]}})
})
