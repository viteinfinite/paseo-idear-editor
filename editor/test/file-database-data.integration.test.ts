import assert from "node:assert/strict"
import test from "node:test"
import {databaseViewData} from "../src/file-database/data.js"
import {createFileDatabaseApi} from "../src/file-database-api.js"
import type {DatabaseMetadata, FileDatabaseApi, FileDatabaseRecord, NativeDatabaseChange} from "../src/file-database-api.js"

const target = {repositoryId: "shared-read-tests", directoryPath: "content"}
const record: FileDatabaseRecord = {id: "one", title: "One", status: "Draft", channel: "", owner: "", due: "", priority: "", tags: [], version: "one"}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no})
  return {promise, resolve, reject}
}
function adapter(listRecords: FileDatabaseApi["listRecords"]): FileDatabaseApi {
  return {kind: "browser-debug", listRecords, updateFields: async () => record}
}

test("concurrent database views share records and metadata, while explicit reload reads disk again", async () => {
  const pending = deferred<FileDatabaseRecord[]>()
  let reads = 0
  let metadata: DatabaseMetadata | undefined
  const source = {...adapter(async () => {reads++; return pending.promise}), get metadata() {return metadata}}
  const first = databaseViewData(target, source)
  const second = databaseViewData(target, adapter(async () => {throw new Error("duplicate read")}))
  const loads = [first.api.listRecords(), second.api.listRecords()]
  await Promise.resolve()
  assert.equal(reads, 1)
  metadata = {version: "marker", properties: {status: {type: "select", options: ["Draft"]}}}
  pending.resolve([record])
  const [a, b] = await Promise.all(loads)
  assert.equal(a, b)
  assert.deepEqual(second.api.metadata, metadata)
  await first.api.listRecords()
  assert.equal(reads, 2)
  const other = databaseViewData({...target, directoryPath: "other"}, adapter(async () => []))
  assert.deepEqual(await other.api.listRecords(), [])
})

test("a failed shared read is delivered to every caller and does not poison reload", async () => {
  const pending = deferred<FileDatabaseRecord[]>()
  let reads = 0
  const source = adapter(async () => ++reads === 1 ? pending.promise : [record])
  const first = databaseViewData(target, source)
  const second = databaseViewData(target, source)
  const loads = Promise.allSettled([first.api.listRecords(), second.api.listRecords()])
  pending.reject(new Error("marker removed"))
  assert.deepEqual((await loads).map(result => result.status), ["rejected", "rejected"])
  assert.deepEqual(await first.api.listRecords(), [record])
  assert.equal(reads, 2)
})

test("overlapping native responses retain the metadata belonging to each record snapshot", async () => {
  const old = deferred<unknown>()
  const fresh = deferred<unknown>()
  let reads = 0
  const source = createFileDatabaseApi({...target, invoke: command => {
    if (command === "update_file_database_record") return Promise.resolve(record)
    return ++reads === 1 ? old.promise : fresh.promise
  }})
  const first = databaseViewData(target, source)
  const second = databaseViewData(target, source)
  const staleLoad = first.api.listRecords()
  await Promise.resolve()
  await second.api.updateFields("one", {status: "Ready"}, "one")
  const replacementLoad = second.api.listRecords()
  await Promise.resolve()
  fresh.resolve({records: [{...record, version: "fresh"}], metadata: {version: "fresh-marker", properties: {}}})
  old.resolve({records: [record], metadata: {version: "old-marker", properties: {}}})
  assert.equal((await replacementLoad)[0].version, "fresh")
  await staleLoad
  assert.equal(second.api.metadata?.version, "fresh-marker")
  assert.equal(first.api.metadata?.version, "old-marker")
})

test("write invalidation detaches an older read without clearing the replacement read", async () => {
  const old = deferred<FileDatabaseRecord[]>()
  const fresh = deferred<FileDatabaseRecord[]>()
  let reads = 0
  const source = adapter(async () => ++reads === 1 ? old.promise : fresh.promise)
  const writer = databaseViewData(target, source)
  const peer = databaseViewData(target, source)
  const unsubscribe = peer.subscribe(() => {})
  try {
    const staleLoad = peer.api.listRecords()
    await Promise.resolve()
    await writer.api.updateFields("one", {status: "Ready"}, "one")
    const reload = peer.api.listRecords()
    await Promise.resolve()
    old.resolve([record])
    await staleLoad
    const joinedReload = writer.api.listRecords()
    const updated = {...record, status: "Ready", version: "two"}
    fresh.resolve([updated])
    assert.deepEqual(await reload, [updated])
    assert.deepEqual(await joinedReload, [updated])
    assert.equal(reads, 2)
  } finally {unsubscribe()}
})

test("native peers share one event subscription and release it after the last view", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  const registration = deferred<() => void>()
  let subscriptions = 0
  let releases = 0
  let changed: ((event: {payload: NativeDatabaseChange}) => void) | undefined
  Object.defineProperty(globalThis, "window", {configurable: true, value: {__TAURI__: {event: {
    listen: async (_name: string, callback: (event: {payload: NativeDatabaseChange}) => void) => {subscriptions++; changed = callback; return registration.promise},
  }}}})
  const source: FileDatabaseApi = {...adapter(async () => [record]), kind: "tauri"}
  const first = databaseViewData(target, source)
  const second = databaseViewData(target, source)
  let notifications = 0
  const releaseFirst = first.subscribe(() => {notifications++})
  const releaseSecond = second.subscribe(() => {notifications++})
  try {
    assert.equal(subscriptions, 1)
    changed!({payload: {targetId: target.repositoryId, directoryPath: target.directoryPath, kind: "records"}})
    assert.equal(notifications, 2)
    releaseFirst()
    releaseSecond()
    registration.resolve(() => {releases++})
    await registration.promise
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(releases, 1)
  } finally {
    releaseFirst()
    releaseSecond()
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

test("native changes isolate exact database targets and local writes notify peers once", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  const callbacks = new Set<(event: {payload: NativeDatabaseChange}) => void>()
  const emit = (payload: NativeDatabaseChange) => {for (const callback of callbacks) callback({payload})}
  const payload: NativeDatabaseChange = {targetId: target.repositoryId, directoryPath: target.directoryPath, kind: "records"}
  Object.defineProperty(globalThis, "window", {configurable: true, value: {__TAURI__: {event: {
    listen: async (_name: string, callback: (event: {payload: NativeDatabaseChange}) => void) => {
      callbacks.add(callback)
      return () => {callbacks.delete(callback)}
    },
  }}}})
  const source: FileDatabaseApi = {...adapter(async () => [record]), kind: "tauri", updateFields: async () => {emit(payload); return record}}
  const writer = databaseViewData(target, source)
  const peer = databaseViewData(target, source)
  const other = databaseViewData({...target, directoryPath: "content/other"}, source)
  let own = 0, changes = 0, unrelated = 0
  const releases = [writer.subscribe(() => {own++}), peer.subscribe(() => {changes++}), other.subscribe(() => {unrelated++})]
  try {
    await writer.api.updateFields("one", {status: "Ready"}, "one")
    assert.deepEqual([own, changes, unrelated], [0, 1, 0])
    emit({...payload, targetId: "other-workspace"})
    emit({...payload, directoryPath: "content/child"})
    assert.deepEqual([own, changes, unrelated], [0, 1, 0])
    emit(payload)
    assert.deepEqual([own, changes, unrelated], [1, 2, 0])
  } finally {
    releases.forEach(release => release())
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

test("a native event arriving after its invoke result does not repeat local invalidation", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  let deliver!: (event: {payload: NativeDatabaseChange}) => void
  let mutationId: string | undefined
  Object.defineProperty(globalThis, "window", {configurable: true, value: {__TAURI__: {event: {
    listen: async (_name: string, callback: typeof deliver) => {deliver = callback; return () => {}},
  }}}})
  const source = createFileDatabaseApi({...target, invoke: async (_command, args) => {
    mutationId = args.mutationId as string
    return record
  }})
  const writer = databaseViewData(target, source)
  const peer = databaseViewData(target, source)
  let own = 0, changes = 0
  const releases = [writer.subscribe(() => {own++}), peer.subscribe(() => {changes++})]
  try {
    await writer.api.updateFields("one", {status: "Ready"}, "one")
    assert.equal(typeof mutationId, "string")
    deliver({payload: {targetId: target.repositoryId, directoryPath: target.directoryPath, kind: "records", mutationId}})
    assert.deepEqual([own, changes], [0, 1])
    deliver({payload: {targetId: target.repositoryId, directoryPath: target.directoryPath, kind: "records", mutationId: "external-change"}})
    assert.deepEqual([own, changes], [1, 2])
  } finally {
    releases.forEach(release => release())
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else Reflect.deleteProperty(globalThis, "window")
  }
})
