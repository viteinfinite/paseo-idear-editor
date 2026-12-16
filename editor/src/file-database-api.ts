import {activeFolderContextId} from "./folder-windows/context.js"
import {identifyDatabaseMutation} from "./file-database/mutation-events.js"
export type RecordStatus = string

export interface FileDatabaseRecord {
  id: string
  title: string
  status: RecordStatus
  channel: string
  owner: string
  due: string
  priority: string
  tags: string[]
  version: string
  properties?: Record<string, string>
  readOnlyFields?: string[]
  arrayFields?: string[]
}

export type FileDatabaseFields = Record<string, string>

export interface DatabaseProperty {type: "select" | "multiselect"; options: string[]}
export interface DatabaseMetadata {properties: Record<string, DatabaseProperty>; version: string}

export type DatabaseChangeKind = "records" | "structure" | "metadata"
export interface DatabaseChange {kind?: DatabaseChangeKind; deletedGroup?: {field: string; value: string}}
export interface NativeDatabaseChange extends DatabaseChange {targetId: string; directoryPath: string; kind: DatabaseChangeKind; mutationId?: string}
export interface DeleteGroupResult {metadata: DatabaseMetadata; affectedRecords: number}
export interface DatabaseSnapshot {records: FileDatabaseRecord[]; metadata: DatabaseMetadata | undefined}

export interface FileDatabaseApi {
  readonly kind: "tauri" | "browser-debug" | "paseo"
  readonly metadata?: DatabaseMetadata
  createRecord?(field: string, value: string, expectedVersion: string): Promise<FileDatabaseRecord>
  deleteGroup?(field: string, value: string, expectedVersion: string, expectedRecords: Record<string, string>): Promise<DeleteGroupResult>
  addGroup?(field: string, value: string, discoveredValues: string[], expectedVersion: string): Promise<DatabaseMetadata>
  listRecords(): Promise<FileDatabaseRecord[]>
  listSnapshot?(): Promise<DatabaseSnapshot>
  updateFields(id: string, fields: FileDatabaseFields, expectedVersion: string | null): Promise<FileDatabaseRecord>
}

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>

export interface FileDatabaseApiOptions {
  repositoryId: string
  directoryPath: string
  invoke?: Invoke
}

interface TauriWindow extends Window {
  __TAURI__?: {core?: {invoke?: Invoke}}
}

export function createFileDatabaseApi(options: FileDatabaseApiOptions): FileDatabaseApi {
  const invoke = options.invoke ?? (typeof window === "undefined" ? undefined : (window as TauriWindow).__TAURI__?.core?.invoke)
  if (!invoke) throw new Error("Native file database access is unavailable")
  const contextId = activeFolderContextId(options.repositoryId)
  let metadata: DatabaseMetadata | undefined
  const invokeMutation = (command: string, args: Record<string, unknown>) => invoke(command, {...args, mutationId: identifyDatabaseMutation()})
  const listSnapshot = async (): Promise<DatabaseSnapshot> => {
    const payload = await invoke(contextId ? "list_folder_database_records" : "list_file_database_records", {
      ...(contextId ? {contextId} : {repositoryId: options.repositoryId}),
      directoryPath: options.directoryPath,
    })
    const records = parseRecordList(payload)
    const currentMetadata = payload && typeof payload === "object" && "metadata" in payload ? parseDatabaseMetadata(payload.metadata) : undefined
    metadata = currentMetadata
    return {records, metadata: currentMetadata}
  }
  const api: FileDatabaseApi = {
    get metadata() {return metadata},
    kind: "tauri",
    listSnapshot,
    async listRecords() {return (await listSnapshot()).records},
    async createRecord(field, value, expectedVersion) {
      const payload = await invokeMutation(contextId ? "create_folder_database_record" : "create_file_database_record", {input: {
        ...(contextId ? {contextId} : {repositoryId: options.repositoryId}), directoryPath: options.directoryPath,
        field, value, expectedVersion,
      }})
      return parseRecord(payload)
    },
    async deleteGroup(field, value, expectedVersion, expectedRecords) {
      const payload = await invokeMutation(contextId ? "delete_folder_database_group" : "delete_file_database_group", {input: {
        ...(contextId ? {contextId} : {repositoryId: options.repositoryId}), directoryPath: options.directoryPath,
        field, value, expectedVersion, expectedRecords,
      }}) as {metadata?: unknown; affectedRecords?: unknown}
      if (!payload || typeof payload.affectedRecords !== "number") throw new Error("Deletion result was invalid; reload to check the current files")
      metadata = parseDatabaseMetadata(payload.metadata)
      return {metadata, affectedRecords: payload.affectedRecords}
    },
    async addGroup(field, value, discoveredValues, expectedVersion) {
      if (!expectedVersion) throw new Error("Reload before adding a group")
      const payload = await invokeMutation(contextId ? "add_folder_database_group" : "add_file_database_group", {input: {
        ...(contextId ? {contextId} : {repositoryId: options.repositoryId}), directoryPath: options.directoryPath,
        field, value, discoveredValues, expectedVersion,
      }})
      metadata = parseDatabaseMetadata(payload)
      return metadata
    },
    async updateFields(recordId, fields, expectedVersion) {
      if (!expectedVersion) throw new Error("The record has no native content version; reload before saving")
      const payload = await invokeMutation(contextId ? "update_folder_database_record" : "update_file_database_record", {
        input: {
          ...(contextId ? {contextId} : {repositoryId: options.repositoryId}),
          directoryPath: options.directoryPath,
          recordId,
          fields,
          expectedVersion,
        },
      })
      return parseRecord(payload)
    },
  }
  return api
}

function parseRecordList(payload: unknown): FileDatabaseRecord[] {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as {records?: unknown}).records)) {
    throw new Error("Records response was not an array")
  }
  return (payload as {records: unknown[]}).records.map((record) => parseRecord(record))
}

function parseRecord(value: unknown): FileDatabaseRecord {
  if (!value || typeof value !== "object") throw new Error("A file database record was invalid")
  const record = value as Record<string, unknown>
  const version = record.version
  if (
    typeof record.id !== "string"
    || typeof record.title !== "string"
    || typeof record.status !== "string"
    || (typeof version !== "string" || !version)
  ) throw new Error("A file database record was invalid")
  return {
    id: record.id,
    title: record.title,
    status: record.status as RecordStatus,
    channel: typeof record.channel === "string" ? record.channel : "Unassigned",
    owner: typeof record.owner === "string" ? record.owner : "Unassigned",
    due: typeof record.due === "string" ? record.due : "",
    priority: typeof record.priority === "string" ? record.priority : "Low",
    tags: Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === "string") : [],
    version,
    properties: record.properties && typeof record.properties === "object" && !Array.isArray(record.properties) ? Object.fromEntries(Object.entries(record.properties).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : undefined,
    arrayFields: Array.isArray(record.arrayFields) ? record.arrayFields.filter((field): field is string => typeof field === "string") : [],
    readOnlyFields: Array.isArray(record.readOnlyFields) ? record.readOnlyFields.filter((field): field is string => typeof field === "string") : [],
  }
}

/** Older debug adapters provide compatibility fields without a metadata map. */
export function recordProperties(record: FileDatabaseRecord): Record<string, string> {
  return record.properties ?? {title: record.title, status: record.status, owner: record.owner, channel: record.channel, due: record.due}
}
export function databaseFields(records: readonly FileDatabaseRecord[], configuredFields: readonly string[] = []): string[] {
  return ["title", ...[...new Set([...configuredFields, ...records.flatMap(record => Object.keys(recordProperties(record)))])].filter(key => key !== "title").sort()]
}
export function recordField(record: FileDatabaseRecord, field: string): string {
  const properties = recordProperties(record)
  return field === "title" ? record.title : Object.hasOwn(properties, field) ? properties[field]! : ""
}
export function editableRecordField(record: FileDatabaseRecord, field: string): boolean {
  return !record.readOnlyFields?.includes(field)
}

export function parseDatabaseMetadata(value: unknown): DatabaseMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Database metadata was invalid")
  const metadata = value as Record<string, unknown>
  if (typeof metadata.version !== "string" || !metadata.version || !metadata.properties || typeof metadata.properties !== "object" || Array.isArray(metadata.properties)) throw new Error("Database metadata was invalid")
  const entries = Object.entries(metadata.properties).map(([field, raw]) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Database property was invalid")
    const property = raw as Record<string, unknown>
    if (!["select", "multiselect"].includes(property.type as string) || !Array.isArray(property.options) || property.options.some(option => typeof option !== "string")) throw new Error("Database property was invalid")
    return [field, {type: property.type as DatabaseProperty["type"], options: property.options as string[]} ] as const
  })
  return {version: metadata.version, properties: Object.fromEntries(entries)}
}
