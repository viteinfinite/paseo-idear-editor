import type {MarkdownBlockPlugin} from "../markdown-document.js"

export const FILE_DATABASE_VIEW_PLUGIN_ID = "file-db-view.v1"
export const FILE_DATABASE_VIEWS = ["list", "kanban"] as const

export type FileDatabaseViewType = (typeof FILE_DATABASE_VIEWS)[number]

export interface FileDatabaseViewConfig {
  database: string
  view: FileDatabaseViewType
  title: string
  groupBy?: string
  groupOrder?: Record<string, string[]>
}

export const fileDatabaseViewPlugin: MarkdownBlockPlugin<FileDatabaseViewConfig> = {
  id: FILE_DATABASE_VIEW_PLUGIN_ID,
  contentMode: "opaque",
  parseBody: parseFileDatabaseViewConfig,
}

export function parseFileDatabaseViewConfig(source: string): FileDatabaseViewConfig {
  if (source.length > 16_384) throw new Error("File database view payload is too large")

  let value: unknown
  try {
    value = JSON.parse(source)
  } catch {
    throw new Error("File database view payload must be valid JSON")
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("File database view payload must be a JSON object")
  }

  const payload = value as Record<string, unknown>
  const unknownKeys = Object.keys(payload).filter((key) => key !== "database" && key !== "view" && key !== "title" && key !== "groupBy" && key !== "groupOrder")
  if (unknownKeys.length > 0) throw new Error(`Unsupported file database view option: ${unknownKeys[0]}`)
  if (!FILE_DATABASE_VIEWS.includes(payload.view as FileDatabaseViewType)) {
    throw new Error("File database view must be either list or kanban")
  }
  if (payload.title !== undefined && typeof payload.title !== "string") {
    throw new Error("File database view title must be a string")
  }

  if ((typeof payload.database !== "string" || !payload.database.trim() || payload.database.length > 4096)) {
    throw new Error("File database reference must be a nonempty string of 4096 characters or fewer")
  }
  if (payload.groupBy !== undefined && (typeof payload.groupBy !== "string" || !payload.groupBy || payload.groupBy.length > 128)) throw new Error("Group by must be a field name")
  if (payload.groupOrder !== undefined && (!payload.groupOrder || typeof payload.groupOrder !== "object" || Array.isArray(payload.groupOrder) || Object.values(payload.groupOrder).some(values => !Array.isArray(values) || values.length > 1000 || values.some(value => typeof value !== "string" || value.length > 4096)))) throw new Error("Group order must contain lists of group names")
  const title = (payload.title ?? "Database") as string
  if (title.length > 120) throw new Error("File database view title must be 120 characters or fewer")
  return {database: payload.database as string, view: payload.view as FileDatabaseViewType, title, ...(payload.groupBy === undefined ? {} : {groupBy: payload.groupBy as string}), ...(payload.groupOrder === undefined ? {} : {groupOrder: payload.groupOrder as Record<string, string[]>})}
}

export function serializeFileDatabaseViewConfig(config: FileDatabaseViewConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`
}
