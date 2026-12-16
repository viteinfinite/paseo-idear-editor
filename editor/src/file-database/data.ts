import type {FileDatabaseApi, DatabaseChange, DatabaseMetadata, DatabaseSnapshot, FileDatabaseRecord, NativeDatabaseChange} from "../file-database-api.js"
import type {DatabaseTarget} from "./standalone.js"
import {isLocalDatabaseMutation} from "./mutation-events.js"

type Listener = (change?: DatabaseChange) => void
interface DatabasePeers {
  listeners: Set<Listener>
  read?: Promise<DatabaseSnapshot>
  releaseNative?: () => void
  nativePending?: boolean
  writes: number
}
const peers = new Map<string, DatabasePeers>()

function releaseUnusedPeers(key: string, group: DatabasePeers): void {
  if (group.listeners.size || group.writes) return
  group.releaseNative?.()
  group.releaseNative = undefined
  if (!group.read && peers.get(key) === group) peers.delete(key)
}

/** Share concurrent reads, but always reread disk after completion or invalidation. */
export function databaseViewData(target: DatabaseTarget, api: FileDatabaseApi) {
  const key = JSON.stringify([api.kind, target.repositoryId, target.directoryPath])
  const ownListeners = new Set<Listener>()
  let metadata = api.metadata
  function groupForTarget(): DatabasePeers {
    let group = peers.get(key)
    if (!group) {
      group = {listeners: new Set(), writes: 0}
      peers.set(key, group)
    }
    return group
  }
  function listenNative(group: DatabasePeers): void {
    const listen = typeof window === "undefined" ? undefined : (window as unknown as {__TAURI__?: {event?: {listen?: (name: string, callback: (event: {payload: NativeDatabaseChange}) => void) => Promise<() => void>}}}).__TAURI__?.event?.listen
    if (api.kind !== "tauri" || !listen || group.nativePending || group.releaseNative) return
    group.nativePending = true
    void listen("file-database-changed", ({payload}) => {
      if (!payload || payload.targetId !== target.repositoryId || payload.directoryPath !== target.directoryPath) return
      if (!["records", "structure", "metadata"].includes(payload.kind)) return
      if (isLocalDatabaseMutation(payload.mutationId)) return
      // Local mutation completion notifies peers once, including on failure.
      if (group.writes) return
      group.read = undefined
      for (const listener of group.listeners) listener(payload)
    }).then(release => {
      group.nativePending = false
      if (!group.listeners.size) release()
      else group.releaseNative = release
    }).catch(() => {group.nativePending = false})
  }
  function notify(change?: DatabaseChange): void {
    const group = peers.get(key)
    if (!group) return
    // A read started before this write must never satisfy its subsequent reload.
    group.read = undefined
    for (const listener of group.listeners) {
      if (!ownListeners.has(listener)) listener(change)
    }
    releaseUnusedPeers(key, group)
  }
  async function listRecords(): Promise<FileDatabaseRecord[]> {
    const group = groupForTarget()
    if (!group.read) {
      const read = Promise.resolve().then(async () => api.listSnapshot
        ? api.listSnapshot()
        : {records: await api.listRecords(), metadata: api.metadata})
      group.read = read
      void read.finally(() => {
        if (group.read === read) group.read = undefined
        releaseUnusedPeers(key, group)
      }).catch(() => { /* Each caller receives the original read failure. */ })
    }
    const snapshot = await group.read
    metadata = snapshot.metadata
    return snapshot.records
  }
  async function mutate<T>(run: () => Promise<T>, change: DatabaseChange): Promise<T> {
    const group = groupForTarget()
    group.writes++
    let succeeded = false
    try {
      const result = await run()
      succeeded = true
      return result
    } finally {
      group.writes--
      notify(succeeded ? change : {kind: change.kind})
      releaseUnusedPeers(key, group)
    }
  }
  return {
    api: {
      kind: api.kind,
      get metadata() {return metadata},
      ...(api.addGroup ? {async addGroup(...args: Parameters<NonNullable<FileDatabaseApi["addGroup"]>>) {
        return mutate(async () => {
          metadata = await api.addGroup!(...args)
          return metadata
        }, {kind: "metadata"})
      }} : {}),
      ...(api.deleteGroup ? {async deleteGroup(...args: Parameters<NonNullable<FileDatabaseApi["deleteGroup"]>>) {
        return mutate(async () => {
          const result = await api.deleteGroup!(...args)
          metadata = result.metadata
          return result
        }, {kind: "metadata", deletedGroup: {field: args[0], value: args[1]}})
      }} : {}),
      ...(api.createRecord ? {async createRecord(...args: Parameters<NonNullable<FileDatabaseApi["createRecord"]>>) {
        return mutate(() => api.createRecord!(...args), {kind: "structure"})
      }} : {}),
      listRecords,
      async updateFields(...args: Parameters<FileDatabaseApi["updateFields"]>) {
        return mutate(() => api.updateFields(...args), {kind: "records"})
      },
    } satisfies FileDatabaseApi,
    subscribe(listener: (change?: DatabaseChange) => void): () => void {
      const group = groupForTarget()
      group.listeners.add(listener)
      ownListeners.add(listener)
      listenNative(group)
      return () => {
        group.listeners.delete(listener)
        ownListeners.delete(listener)
        releaseUnusedPeers(key, group)
      }
    },
  }
}
