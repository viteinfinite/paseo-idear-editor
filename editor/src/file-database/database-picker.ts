import type {DirectoryEntry, WorkspaceApi} from "../workspace/workspace-api.js"
import {relativeDatabaseReference, resolveDatabaseBinding} from "./binding.js"

export interface ChooseDatabaseFolderOptions {
  api: Pick<WorkspaceApi, "listRepositoryDirectory">
  repositoryId: string
  initialDirectory?: string
  /** Root classification isn't in a parent listing. Native reads validate it. */
  validateDatabase?: (directoryPath: string) => Promise<void>
  document?: Document
}
export interface DatabaseFolderPicker {
  element: HTMLElement
  result: Promise<string | null>
  dispose(): void
}
const PAGE_SIZE = 50
const MAX_ENTRIES = 10_000

/** Explicit one-level browsing keeps discovery inside the host workspace. */
export function chooseDatabaseFolder(options: ChooseDatabaseFolderOptions): DatabaseFolderPicker {
  const doc = options.document ?? document
  const element = doc.createElement("section")
  element.className = "file-database-picker"
  element.setAttribute("role", "dialog")
  element.setAttribute("aria-label", "Choose database")
  const heading = doc.createElement("h3")
  heading.textContent = "Choose database"
  heading.tabIndex = -1
  const location = doc.createElement("p")
  const controls = doc.createElement("div")
  const content = doc.createElement("div")
  const notice = doc.createElement("p")
  notice.setAttribute("role", "status")
  const error = doc.createElement("p")
  error.setAttribute("role", "alert")
  const pagination = doc.createElement("div")
  element.append(heading, location, controls, notice, error, content, pagination)
  let settle!: (value: string | null) => void
  const result = new Promise<string | null>(resolve => {settle = resolve})
  let disposed = false
  let generation = 0
  let current = ""
  let currentIsDatabase = false
  let folders: DirectoryEntry[] = []
  let page = 0
  const listeners = new AbortController()

  function button(label: string, action: () => void): HTMLButtonElement {
    const button = doc.createElement("button")
    button.type = "button"
    button.textContent = label
    button.onclick = () => {if (!disposed) action()}
    return button
  }
  function finish(value: string | null): void {
    if (disposed) return
    disposed = true
    generation += 1
    listeners.abort()
    element.remove()
    settle(value)
  }
  const up = button("Parent folder", () => {void load(current.split("/").slice(0, -1).join("/"), false)})
  const refresh = button("Refresh folders", () => {void load(current, currentIsDatabase)})
  const selectCurrent = button("Use this folder", () => {void select(current)})
  const cancel = button("Cancel", () => finish(null))
  controls.append(up, refresh, selectCurrent, cancel)
  element.addEventListener("keydown", event => {
    if (event.key === "Escape") {event.preventDefault(); event.stopPropagation(); finish(null)}
  }, {signal: listeners.signal})

  async function select(path: string): Promise<void> {
    const token = ++generation
    error.textContent = ""
    notice.textContent = "Checking database…"
    selectCurrent.disabled = true
    try {
      await options.validateDatabase?.(path)
      if (!disposed && token === generation) finish(path)
    } catch (cause) {
      if (disposed || token !== generation) return
      error.textContent = cause instanceof Error ? cause.message : String(cause)
      notice.textContent = "Choose a folder containing valid database metadata."
      selectCurrent.disabled = !currentIsDatabase && !options.validateDatabase
    }
  }
  function renderFolders(): void {
    content.replaceChildren()
    pagination.replaceChildren()
    for (const folder of folders.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
      const row = doc.createElement("div")
      const browse = button(`Browse ${folder.name}`, () => {void load(folder.path, folder.isDatabase === true)})
      row.append(browse)
      if (folder.isDatabase) row.append(button(`Use database ${folder.name}`, () => {void select(folder.path)}))
      if (folder.metadataError) {
        const metadata = doc.createElement("p")
        metadata.textContent = folder.metadataError
        row.append(metadata)
      }
      content.append(row)
    }
    if (!folders.length) {
      const empty = doc.createElement("p")
      empty.textContent = "No child folders. Databases contain a .idear file with database: true."
      content.append(empty)
    }
    if (folders.length > PAGE_SIZE) {
      const previous = button("Previous folders", () => {page -= 1; renderFolders()})
      previous.disabled = page === 0
      const next = button("Next folders", () => {page += 1; renderFolders()})
      next.disabled = (page + 1) * PAGE_SIZE >= folders.length
      const range = doc.createElement("span")
      range.textContent = `${page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, folders.length)} of ${folders.length}`
      pagination.append(previous, range, next)
    }
  }
  async function load(path: string, marked: boolean): Promise<void> {
    if (disposed) return
    const token = ++generation
    error.textContent = ""
    notice.textContent = "Loading folders…"
    content.replaceChildren()
    pagination.replaceChildren()
    selectCurrent.disabled = true
    try {
      // Reuse the same validation as Markdown bindings, even for host responses.
      relativeDatabaseReference("__picker__.md", path)
      const entries = await options.api.listRepositoryDirectory(options.repositoryId, path)
      if (disposed || token !== generation) return
      if (entries.length > MAX_ENTRIES) throw new Error("This folder has too many entries to browse. Choose a smaller folder.")
      folders = entries.filter(entry => {
        if (!entry.isDirectory || entry.name.startsWith(".")) return false
        const normalized = resolveDatabaseBinding({repositoryId: options.repositoryId, relativePath: "__picker__.md"}, relativeDatabaseReference("__picker__.md", entry.path)).directoryPath
        if (normalized !== (path ? `${path}/${entry.name}` : entry.name) || entry.name.includes("/")) {
          throw new Error("The workspace returned an invalid folder path")
        }
        return true
      })
      current = path
      currentIsDatabase = marked
      page = 0
      location.textContent = path ? `Workspace / ${path}` : "Workspace root"
      up.disabled = !path
      selectCurrent.disabled = !marked && !options.validateDatabase
      notice.textContent = "Browse folders and choose a marked database."
      renderFolders()
    } catch (cause) {
      if (disposed || token !== generation) return
      error.textContent = cause instanceof Error ? cause.message : String(cause)
      notice.textContent = "Refresh to retry, or browse another folder."
      up.disabled = !current
    }
  }
  void load(options.initialDirectory ?? "", false)
  queueMicrotask(() => {if (!disposed && element.isConnected) heading.focus()})
  return {element, result, dispose: () => finish(null)}
}
