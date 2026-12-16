import assert from "node:assert/strict"
import test from "node:test"
import {nextDatabaseGridCell} from "../src/file-database/grid.js"
import type {FileDatabaseRecord} from "../src/file-database-api.js"

const records = [{id: "one"}, {id: "two"}] as FileDatabaseRecord[]
test("cell navigation follows stable record identity, clamps arrows, and wraps Tab across rows", () => {
  assert.deepEqual(nextDatabaseGridCell(records, {recordId: "one", field: "title"}, "ArrowLeft"), {recordId: "one", field: "title"})
  assert.deepEqual(nextDatabaseGridCell(records, {recordId: "one", field: "status"}, "Tab"), {recordId: "two", field: "title"})
  assert.deepEqual(nextDatabaseGridCell(records, {recordId: "two", field: "title"}, "Shift+Tab"), {recordId: "one", field: "status"})
  assert.deepEqual(nextDatabaseGridCell([...records].reverse(), {recordId: "one", field: "owner"}, "ArrowUp"), {recordId: "two", field: "owner"})
  assert.deepEqual(nextDatabaseGridCell(records, {recordId: "one", field: "owner"}, "End"), {recordId: "one", field: "status"})
})
