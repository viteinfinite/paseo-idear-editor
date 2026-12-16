import assert from "node:assert/strict"
import test from "node:test"
import {createFileDatabaseApi} from "../src/file-database-api.js"

function mutationArguments(args: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(args, "mutationId")) return args
  assert.match(String(args.mutationId), /^[0-9a-f-]{36}$/u)
  const {mutationId, ...payload} = args
  return payload
}

const nativeRecord = {
  id: "brief",
  title: "Brief",
  status: "Draft",
  channel: "Blog",
  owner: "Maya",
  due: "2026-08-20",
  priority: "High",
  tags: ["Launch"],
  body: "# Brief\n",
  version: "abc123",
}

test("Tauri adapter uses typed list and optimistic update commands without HTTP", async () => {
  const calls: Array<[string, Record<string, unknown>]> = []
  const api = createFileDatabaseApi({
    repositoryId: "local-workspace",
    directoryPath: "content",
    invoke: async (command, args) => {
      calls.push([command, mutationArguments(args)])
      return command === "list_file_database_records" ? {records: [nativeRecord]} : {...nativeRecord, status: "Published", version: "def456"}
    },
  })

  const records = await api.listRecords()
  const updated = await api.updateFields("brief", {status: "Published"}, records[0].version)
  assert.equal(api.kind, "tauri")
  assert.equal(updated.status, "Published")
  assert.deepEqual(calls, [
    ["list_file_database_records", {repositoryId: "local-workspace", directoryPath: "content"}],
    ["update_file_database_record", {input: {
      repositoryId: "local-workspace",
      directoryPath: "content",
      recordId: "brief",
      fields: {status: "Published"},
      expectedVersion: "abc123",
    }}],
  ])
})

test("Tauri adapter requires native versions and validates command results", async () => {
  const missingVersion = createFileDatabaseApi({
    repositoryId: "local-workspace",
    directoryPath: "content",
    invoke: async () => ({records: [{...nativeRecord, version: undefined}]}),
  })
  await assert.rejects(() => missingVersion.listRecords(), /record was invalid/)

  const api = createFileDatabaseApi({repositoryId: "local-workspace", directoryPath: "content", invoke: async () => nativeRecord})
  await assert.rejects(() => api.updateFields("brief", {status: "Published"}, null), /no native content version/)
})

test("native access cannot fall back to HTTP when IPC is unavailable", () => {
  assert.throws(() => createFileDatabaseApi({repositoryId: "repo", directoryPath: "content"}), /Native.*unavailable/)
})

test("native database records retain versions and properties without retaining document bodies", async () => {
  const api = createFileDatabaseApi({repositoryId: "repo", directoryPath: "content", invoke: async () => ({records: [nativeRecord]})})
  const [record] = await api.listRecords()
  assert.equal(record.version, nativeRecord.version)
  assert.equal(record.title, nativeRecord.title)
  assert.equal(Object.hasOwn(record, "body"), false)
})

test("native records accept dynamic statuses and reject empty content versions", async () => {
  for (const record of [{...nativeRecord, version: ""}]) {
    const api = createFileDatabaseApi({repositoryId: "repo", directoryPath: "content", invoke: async () => ({records: [record]})})
    await assert.rejects(() => api.listRecords(), /record was invalid/)
  }
})

test("native fixed-field edits send one version-checked fields patch", async () => {
  const calls: Array<{command: string; args: Record<string, unknown>}> = []
  const record = {id: "brief", title: "Edited brief", status: "Draft", version: "next"}
  const api = createFileDatabaseApi({repositoryId: "repo", directoryPath: "content", invoke: async (command, args) => {calls.push({command, args: mutationArguments(args)}); return record}})
  await api.updateFields("brief", {title: "Edited brief", owner: "Maya"}, "previous")
  assert.deepEqual(calls, [{command: "update_file_database_record", args: {input: {repositoryId: "repo", directoryPath: "content", recordId: "brief", fields: {title: "Edited brief", owner: "Maya"}, expectedVersion: "previous"}}}])

})

test("native scalar metadata drives fields without editorial defaults", async () => {
  const api = createFileDatabaseApi({repositoryId: "repo", directoryPath: "content", invoke: async () => ({records: [{...nativeRecord, status: "READY", properties: {status: "READY", team: "Product", score: "42"}, readOnlyFields: ["score"]}]})})
  const [record] = await api.listRecords()
  assert.equal(record.status, "READY")
  assert.deepEqual(record.properties, {status: "READY", team: "Product", score: "42"})
})

test("group additions carry the folder metadata version and keep configured definitions", async () => {
  const calls: unknown[] = []
  const metadata = {version: "marker-one", properties: {stage: {type: "select", options: ["READY"]}, tags: {type: "multiselect", options: ["One"]}}}
  const api = createFileDatabaseApi({repositoryId: "repo", directoryPath: "content", invoke: async (command, args) => {
    calls.push([command, mutationArguments(args)])
    return command === "list_file_database_records" ? {records: [], metadata} : {...metadata, version: "marker-two", properties: {...metadata.properties, stage: {type: "select", options: ["READY", "SENT"]}}}
  }})
  assert.deepEqual(await api.listRecords(), [])
  assert.deepEqual(api.metadata, metadata)
  await api.addGroup!("stage", "SENT", ["READY"], api.metadata!.version)
  assert.equal(api.metadata!.version, "marker-two")
  assert.deepEqual(api.metadata!.properties.stage.options, ["READY", "SENT"])
  assert.deepEqual(calls[1], ["add_file_database_group", {input: {repositoryId: "repo", directoryPath: "content", field: "stage", value: "SENT", discoveredValues: ["READY"], expectedVersion: "marker-one"}}])
})

test("group deletion sends a complete version snapshot and validates its metadata result", async () => {
  const calls: unknown[] = []
  const metadata = {version: "deleted-marker", properties: {status: {type: "select", options: ["SENT"]}}}
  const api = createFileDatabaseApi({repositoryId: "repo", directoryPath: "content", invoke: async (command, args) => {calls.push([command, mutationArguments(args)]); return {metadata, affectedRecords: 2}}})
  const result = await api.deleteGroup!("status", "READY", "marker-before", {first: "one", second: "two"})
  assert.equal(result.affectedRecords, 2)
  assert.deepEqual(api.metadata, metadata)
  assert.deepEqual(calls, [["delete_file_database_group", {input: {repositoryId: "repo", directoryPath: "content", field: "status", value: "READY", expectedVersion: "marker-before", expectedRecords: {first: "one", second: "two"}}}]])
})

test("record creation sends grouping and marker version without choosing a client filename", async () => {
  const calls: unknown[] = []
  const api = createFileDatabaseApi({repositoryId: "repo", directoryPath: "content", invoke: async (command, args) => {calls.push([command, mutationArguments(args)]); return {...nativeRecord, id: "untitled-2", title: "Untitled", status: "READY"}}})
  const created = await api.createRecord!("status", "READY", "marker-before")
  assert.equal(created.id, "untitled-2")
  assert.deepEqual(calls, [["create_file_database_record", {input: {repositoryId: "repo", directoryPath: "content", field: "status", value: "READY", expectedVersion: "marker-before"}}]])
})
