import assert from "node:assert/strict"
import test from "node:test"
import {databasePreferenceKey, databaseRecordPath, savedDatabasePresentation} from "../src/file-database/standalone.js"

test("standalone presentation preferences isolate workspace and exact directory", () => {
  const first = {repositoryId: "one", directoryPath: "content"}
  const second = {repositoryId: "two", directoryPath: "content"}
  const nested = {repositoryId: "one", directoryPath: "content/nested"}
  const map = new Map([[databasePreferenceKey(first), "kanban"]])
  const storage = {getItem: (key: string) => map.get(key) ?? null}
  assert.equal(savedDatabasePresentation(storage, first), "kanban")
  assert.equal(savedDatabasePresentation(storage, second), "list")
  assert.equal(savedDatabasePresentation(storage, nested), "list")
  assert.equal(savedDatabasePresentation({getItem() {throw new Error("storage denied")}}, first), "list")
})
test("record navigation uses the selected folder and rejects unsafe identities", () => {
  assert.equal(databaseRecordPath("content/nested", "launch"), "content/nested/launch.md")
  assert.equal(databaseRecordPath("", "launch"), "launch.md")
  for (const id of ["", ".", "..", "../escape", "a/b", "a\\b", "a\0b"]) assert.throws(() => databaseRecordPath("content", id))
})
