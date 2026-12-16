import assert from "node:assert/strict"
import test from "node:test"
import {
  parseFileDatabaseViewConfig,
  serializeFileDatabaseViewConfig,
} from "../src/plugins/file-database-view.js"

test("file database view accepts only host-supported list and kanban modes", () => {
  assert.deepEqual(parseFileDatabaseViewConfig('{"database":"./content","view":"list"}'), {database: "./content", view: "list", title: "Database"})
  assert.deepEqual(parseFileDatabaseViewConfig('{"database":"./content","view":"kanban","title":"Editorial"}'), {
    database: "./content",
    view: "kanban",
    title: "Editorial",
  })
  assert.throws(() => parseFileDatabaseViewConfig('{"database":"./content","view":"calendar"}'), /list or kanban/)
})

test("file database view rejects URLs, extra options, and malformed payloads", () => {
  assert.throws(
    () => parseFileDatabaseViewConfig('{"database":"./content","view":"list","endpoint":"https://example.com"}'),
    /Unsupported.*endpoint/,
  )
  assert.throws(() => parseFileDatabaseViewConfig("not json"), /valid JSON/)
  assert.throws(() => parseFileDatabaseViewConfig("[]"), /JSON object/)
})

test("file database view serialization is stable and newline-terminated", () => {
  assert.equal(
    serializeFileDatabaseViewConfig({database: "./content", view: "kanban", title: "Roadmap"}),
    '{\n  "database": "./content",\n  "view": "kanban",\n  "title": "Roadmap"\n}\n',
  )
})


test("database references are required and cannot introduce ambient bindings", () => {
  assert.deepEqual(parseFileDatabaseViewConfig('{"database":"../content","view":"list"}'), {database: "../content", view: "list", title: "Database"})
  for (const database of [undefined, "", " ", 12, null]) assert.throws(() => parseFileDatabaseViewConfig(JSON.stringify({database, view: "list"})), /nonempty string/)
  assert.throws(() => parseFileDatabaseViewConfig('{"database":"./content","view":"list","repositoryId":"other"}'), /Unsupported.*repositoryId/)
})
