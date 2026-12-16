import {registerTransferDatabaseView} from "./transfer-lifecycle.js"
import {databaseViewData} from "./data.js"
import {createFileDatabaseApi, type FileDatabaseApi, type DatabaseChangeKind} from "../file-database-api.js"
import {createDatabaseView, type DatabasePresentation, type DatabaseView} from "./view.js"

export interface DatabaseTarget {
  repositoryId: string
  directoryPath: string
}
export function databasePreferenceKey(target: DatabaseTarget): string {
  return `idear.database-view.v1:${encodeURIComponent(target.repositoryId)}:${encodeURIComponent(target.directoryPath)}`
}
export function databaseRecordPath(directoryPath: string, id: string): string {
  if (!id || id === "." || id === ".." || /[\\/\0]/u.test(id)) throw new Error("Invalid database record identity")
  return `${directoryPath ? `${directoryPath}/` : ""}${id}.md`
}
export function savedDatabasePresentation(storage: Pick<Storage, "getItem">, target: DatabaseTarget): DatabasePresentation {
  try {
    return storage.getItem(databasePreferenceKey(target)) === "kanban" ? "kanban" : "list"
  } catch {
    return "list"
  }
}
export function mountStandaloneDatabase(options: {
  host: HTMLElement
  storage?: Pick<Storage, "getItem" | "setItem">
  api?: (target: DatabaseTarget) => FileDatabaseApi
  openRecord: (target: DatabaseTarget, path: string) => void
  onRefresh: (target: DatabaseTarget, kind: Exclude<DatabaseChangeKind, "records">) => void | Promise<void>
  onActivate: (target: DatabaseTarget) => void
}) {
  let view: DatabaseView | null = null
  let target: DatabaseTarget | null = null
  let releaseTransferView: (() => void) | undefined
  const storage = options.storage ?? localStorage
  return {
    get target() {return target},
    open(next: DatabaseTarget): void {
      releaseTransferView?.()
      view?.destroy()
      target = next
      let grouping: {groupBy?: string; groupOrder?: Record<string, string[]>} = {}
      try {
        const parsed: unknown = JSON.parse(storage.getItem(databasePreferenceKey(next) + ":groups") ?? "{}")
        if (parsed && typeof parsed === "object") {
          const value = parsed as typeof grouping
          if (typeof value.groupBy === "string") grouping.groupBy = value.groupBy
          if (value.groupOrder && typeof value.groupOrder === "object" && !Array.isArray(value.groupOrder)) {
            grouping.groupOrder = Object.fromEntries(Object.entries(value.groupOrder).filter((entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].every(item => typeof item === "string")))
          }
        }
      } catch { /* View preferences are optional. */ }
      const data = databaseViewData(next, options.api?.(next) ?? createFileDatabaseApi(next))
      view = createDatabaseView({
        title: next.directoryPath.split("/").at(-1) || "Workspace",
        api: data.api,
        subscribe: data.subscribe,
        presentation: savedDatabasePresentation(storage, next),
        ...grouping,
        onGroupingChange(groupBy, groupOrder) {
          try {storage.setItem(databasePreferenceKey(next) + ":groups", JSON.stringify({groupBy, groupOrder}))} catch { /* View preferences are optional. */ }
        },
        onPresentationChange(value) {
          try {
            storage.setItem(databasePreferenceKey(next), value)
          } catch {
            // View preference is optional.
          }
        },
        openRecord(id) {
          options.openRecord(next, databaseRecordPath(next.directoryPath, id))
        },
        onRefresh: kind => options.onRefresh(next, kind),
      })
      releaseTransferView = registerTransferDatabaseView(next.repositoryId, view)
      view.element.classList.add("file-database-standalone")
      options.host.append(view.element)
      options.onActivate(next)
      void view.refresh()
    },
    settleEdits(): Promise<boolean> {return view?.settleEdits() ?? Promise.resolve(true)},
    close(): void {
      releaseTransferView?.()
      releaseTransferView = undefined
      view?.destroy()
      view = null
      target = null
    },
    refresh(): Promise<void> {return view?.refresh() ?? Promise.resolve()},
  }
}
