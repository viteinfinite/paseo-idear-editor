import {MarkdownSurface} from "../editor/surface.js"
import type {DatabaseSnapshot, FileDatabaseApi} from "../file-database-api.js"
import {chooseDatabaseFolder, DatabaseNodeView, databaseRecordPath, mountStandaloneDatabase} from "../file-database/index.js"
import {prepareDatabaseTransfer, refreshTransferDatabases} from "../file-database/transfer-lifecycle.js"
import {fileDatabaseViewPlugin} from "../plugins/file-database-view.js"
import {PaseoDocument, type PaseoRpc} from "./document.js"
import {agentIdFromHref, linkedWorkspaceFile, relativeFileHref} from "./tags.js"
import {mountPaseoSelectionComposer} from "./selection-composer.js"
import {mountDiscussions} from "./discussions.js"
import {mountFindBar} from "./find-bar.js"
import {mountDocumentToolbar} from "./toolbar.js"
import {mountLinkBubble} from "./link-bubble.js"
import {mountOverflowMenu} from "./menu.js"
import {mountToolbarIcons} from "../toolbar-icons.js"
import "./paseo.css"

interface WorkspaceIndex {files: string[]; databases: string[]; warnings?: string[]}

function databaseApi(rpc: PaseoRpc, directoryPath: string): FileDatabaseApi {
  const listSnapshot = () => rpc<DatabaseSnapshot>("listDatabase", {directoryPath})
  return {
    kind: "paseo",
    listSnapshot,
    async listRecords() {return (await listSnapshot()).records},
    updateFields: (recordId, fields, expectedVersion) => rpc("updateRecord", {directoryPath, recordId, fields, expectedVersion}),
    createRecord: (field, value, expectedVersion) => rpc("createRecord", {directoryPath, field, value, expectedVersion}),
  }
}

function databaseDirectories(databases: string[], directory: string) {
  const prefix = directory ? directory + "/" : ""
  const names = new Set(databases.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length).split("/")[0]).filter(Boolean))
  return Array.from(names, name => ({name, path: prefix + name, isDirectory: true, isDatabase: databases.includes(prefix + name)}))
}

/** Storage may be unavailable in the sandboxed HtmlFrame. */
function preferences() {
  try {return window.localStorage} catch {
    const values = new Map<string, string>()
    return {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => {values.set(key, value)}}
  }
}

export function mountPaseoEditor(host: HTMLElement, rpc: PaseoRpc, initialPath?: string, onDirtyChange?: (dirty: boolean) => void,
  onDocumentOpened?: (path: string | null) => void): () => void {
  host.classList.add("paseo-editor")
  host.innerHTML = `<header><div class="paseo-toolbar"></div><span class="paseo-title"></span>
    <div class="paseo-header-actions"><span class="paseo-sync" hidden><span class="paseo-sync-dot" aria-hidden="true"></span><output role="status"></output></span>
    <button type="button" class="recover" hidden>Recover draft</button>
    <button type="button" class="paseo-icon-button paseo-menu-button" title="More actions" aria-label="More actions"><span data-toolbar-icon="more"></span></button>
    <div class="paseo-menu" role="dialog" aria-label="More actions"><select aria-label="Open document or database"></select>
    <button type="button" class="refresh"><span data-toolbar-icon="reload"></span>Refresh</button><button type="button" class="new-db"><span data-toolbar-icon="table"></span>New database</button>
    <div class="paseo-menu-document"></div></div></div></header>
    <p class="paseo-status-detail" aria-hidden="true" hidden></p>
    <section class="paseo-create" aria-label="Create database" hidden><label>New folder path <input type="text" name="directory" autocomplete="off" placeholder="Tasks or docs/Tasks"></label>
    <button type="button" class="create">Create database</button><button type="button" class="cancel">Cancel</button><output role="alert"></output></section>
    <details class="paseo-index-warning" hidden><summary>Workspace indexing notice</summary><pre></pre></details>
    <section class="paseo-recovery" hidden><label>Markdown draft <textarea readonly></textarea></label>
    <button type="button" class="reopen">Reopen saved version</button><button type="button" class="close">Close draft</button></section>
    <output class="paseo-agent-notice" role="status" hidden></output>
    <main class="paseo-content"></main>`
  mountToolbarIcons(host)
  const menuButton = host.querySelector<HTMLButtonElement>(".paseo-menu-button")!
  const menu = mountOverflowMenu(menuButton, host.querySelector(".paseo-menu")!)
  const documentMenu = host.querySelector<HTMLElement>(".paseo-menu-document")!
  const title = host.querySelector<HTMLElement>(".paseo-title")!
  const picker = host.querySelector("select")!
  const refresh = host.querySelector<HTMLButtonElement>(".refresh")!
  const newDatabase = host.querySelector<HTMLButtonElement>(".new-db")!
  const createForm = host.querySelector<HTMLElement>(".paseo-create")!
  const indexWarning = host.querySelector<HTMLDetailsElement>(".paseo-index-warning")!
  function showIndexWarnings(warnings: readonly string[]) {
    indexWarning.hidden = !warnings.length
    indexWarning.querySelector("pre")!.textContent = warnings.join("\n")
  }
  const recover = host.querySelector<HTMLButtonElement>(".recover")!
  const recovery = host.querySelector<HTMLElement>(".paseo-recovery")!
  const draft = recovery.querySelector("textarea")!
  const reopen = recovery.querySelector<HTMLButtonElement>(".reopen")!
  const directory = createForm.querySelector("input")!
  const createError = createForm.querySelector("output")!
  const syncIndicator = host.querySelector<HTMLElement>(".paseo-sync")!
  const status = syncIndicator.querySelector("output")!
  const statusDetail = host.querySelector<HTMLElement>(".paseo-status-detail")!
  /** Synced and saving show only the dot; notices and errors stay readable in the row. */
  function showStatus(text: string, state: "synced" | "saving" | "notice" | "error" = "notice", detail = text) {
    status.textContent = text
    syncIndicator.dataset.state = state
    syncIndicator.title = detail
    syncIndicator.hidden = !text
    // Narrow panels truncate the row's error; this line repeats it in full (CSS shows it only there).
    statusDetail.hidden = state !== "error"
    statusDetail.textContent = state === "error" ? text : ""
  }
  const content = host.querySelector("main")!
  const agentNotice = host.querySelector<HTMLOutputElement>(".paseo-agent-notice")!
  function reportAgentError(message: string) {
    if (disposed) return
    agentNotice.hidden = !message
    agentNotice.textContent = message
  }
  const discussions = mountDiscussions(host, rpc)
  const repositoryId = "paseo-workspace"
  let index: WorkspaceIndex = {files: [], databases: []}
  let active = ""
  let disposed = false
  let navigating = false
  let dirty = false
  function reportDirty(next: boolean) {
    if (dirty === next) return
    dirty = next
    onDirtyChange?.(next)
  }
  let room: PaseoDocument | undefined
  let sourceError: Error | undefined
  let surface: MarkdownSurface | undefined
  let toolbar: ReturnType<typeof mountDocumentToolbar> | undefined
  const toolbarRoot = host.querySelector<HTMLElement>(".paseo-toolbar")!
  let composer: ReturnType<typeof mountPaseoSelectionComposer> | undefined
  let linkBubble: ReturnType<typeof mountLinkBubble> | undefined
  let findBar: ReturnType<typeof mountFindBar> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const database = mountStandaloneDatabase({
    host: content, storage: preferences(), api: target => databaseApi(rpc, target.directoryPath),
    openRecord: (_target, path) => {void open("file:" + path)},
    onRefresh: () => loadIndex(), onActivate: () => {},
  })
  function error(cause: unknown) {
    if (disposed) return
    showStatus(cause instanceof Error ? cause.message : String(cause), "error")
    if (room) recover.hidden = false
  }
  async function loadIndex() {
    const next = await rpc<WorkspaceIndex>("index", {})
    if (disposed) return
    index = next
    showIndexWarnings(next.warnings ?? [])
    picker.replaceChildren(new Option("Open a document or database…", ""))
    for (const [label, prefix, paths] of [["Databases", "db:", next.databases], ["Markdown", "file:", next.files]] as const) {
      const group = document.createElement("optgroup")
      group.label = label
      for (const path of paths) group.append(new Option(path || "Workspace root", prefix + path))
      picker.append(group)
    }
    picker.value = active
    composer?.refresh()
  }
  async function sync() {
    const current = room
    if (!current || !surface) return
    if (sourceError) throw sourceError
    if (current.dirty) surface.assertCanSave()
    await current.sync(() => !surface?.view.composing && !toolbar?.composing, source => {
      if (current !== room) return
      surface?.replaceSource(source, "peer")
      findBar?.refresh()
      toolbar?.updateSource()
      composer?.refresh()
    })
    if (!disposed && current === room) {
      toolbar?.refresh()
      reportDirty(current.dirty)
      recover.hidden = true
      showStatus(current.dirty ? "Saving…" : "Synced", current.dirty ? "saving" : "synced")
    }
  }
  /** Background saves retry on their own, so a dropped request is a notice, not a red banner. */
  let failedSyncs = 0
  function syncFailed(cause: unknown) {
    if (disposed) return
    failedSyncs++
    const message = cause instanceof Error ? cause.message : String(cause)
    if (sourceError || failedSyncs >= 5) {error(cause); return}
    showStatus(room?.dirty ? "Not saved yet — retrying…" : "Reconnecting…", "notice", message)
  }
  function schedule(delay: number) {
    clearTimeout(timer)
    if (!room || disposed) return
    timer = setTimeout(async () => {
      try {
        await sync()
        failedSyncs = 0
      } catch (cause) {syncFailed(cause)}
      if (!navigating) schedule(failedSyncs ? Math.min(10_000, 1000 * 2 ** failedSyncs) : room?.dirty ? 500 : 1000)
    }, delay)
  }
  function clear() {
    clearTimeout(timer)
    sourceError = undefined
    toolbar?.destroy()
    toolbar = undefined
    linkBubble?.destroy()
    linkBubble = undefined
    findBar?.destroy()
    findBar = undefined
    content.classList.remove("document-scroll")
    composer?.destroy()
    reportAgentError("")
    composer = undefined
    surface?.destroy()
    surface = undefined
    room?.destroy()
    room = undefined
    database.close()
    recover.hidden = true
    content.replaceChildren()
  }
  function mountDocument(next: PaseoDocument) {
    room = next
    const path = next.path
    function edited(source: string) {
      next.edit(source)
      reportDirty(next.dirty)
      composer?.refresh()
      toolbar?.updateSource()
      toolbar?.refresh()
      findBar?.refresh()
      showStatus("Saving…", "saving")
      schedule(80)
    }
    content.classList.add("document-scroll")
    surface = new MarkdownSurface(content, {
      source: next.source, plugins: [fileDatabaseViewPlugin], onChange: edited,
      onSelectionChange: () => {toolbar?.refresh(); linkBubble?.refresh(); findBar?.refresh()},
      pluginNodeView: (node, view, getPos) => new DatabaseNodeView(node, view, getPos, {
        document: {repositoryId, relativePath: path}, api: target => databaseApi(rpc, target.directoryPath),
        chooseDatabase: (_repositoryId, initialDirectory) => chooseDatabaseFolder({repositoryId, initialDirectory,
          api: {listRepositoryDirectory: async (_id, directory) => databaseDirectories(index.databases, directory)},
          validateDatabase: async directory => {await databaseApi(rpc, directory).listRecords()},
        }),
        openRecord: (target, id) => {void open("file:" + databaseRecordPath(target.directoryPath, id))},
        refreshSidebar: () => loadIndex(),
      }),
    })
    // A peer projection can replace ProseMirror state. The room's undo history
    // tracks our Yjs transactions and keeps remote edits intact.
    function history(redo: boolean) {
      if (!(redo ? next.redo() : next.undo())) return
      reportDirty(next.dirty)
      try {
        surface!.replaceSource(next.source, "peer")
        sourceError = undefined
        content.inert = false
      } catch (cause) {
        sourceError = cause instanceof Error ? cause : new Error(String(cause))
        content.inert = true
        error(sourceError)
      }
      toolbar?.updateSource()
      toolbar?.refresh()
      findBar?.refresh()
      composer?.refresh()
      if (!sourceError) showStatus("Saving…", "saving")
      schedule(0)
    }
    toolbar = mountDocumentToolbar(toolbarRoot, surface, next, {menu: documentMenu, drawerHost: host}, {
      canFormat: () => !sourceError,
      history,
      save: saveNow,
      editSource(source) {
        try {
          surface!.replaceSource(source)
          sourceError = undefined
          content.inert = false
        } catch (cause) {
          sourceError = cause instanceof Error ? cause : new Error(String(cause))
          content.inert = true
        }
        edited(source)
        if (sourceError) error(sourceError)
      },
    })
    linkBubble = mountLinkBubble(surface, host, {
      openLabel: href => linkAction(href)?.label ?? null,
      open: href => linkAction(href)?.run(),
      edit: () => toolbar?.editLink(),
    })
    findBar = mountFindBar(surface, {
      before: content, menu: documentMenu,
      canFind: () => !sourceError && !navigating,
      replace(run) {
        next.closeUndoStep()
        run()
        next.closeUndoStep()
      },
    })
    const editorElement = surface.view.dom
    editorElement.addEventListener("keydown", event => {
      if (event.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return
      const key = event.key.toLowerCase()
      if (key !== "z" && key !== "y") return
      event.preventDefault()
      event.stopImmediatePropagation()
      history(key === "y" || event.shiftKey)
    }, true)
    editorElement.addEventListener("beforeinput", event => {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return
      event.preventDefault()
      event.stopImmediatePropagation()
      history(event.inputType === "historyRedo")
    }, true)
    composer = mountPaseoSelectionComposer(surface, path, rpc, async () => {
      const release = await prepareDatabaseTransfer(repositoryId)
      try {
        await sync()
        await flushDocumentBeforeNavigation()
        return release
      } catch (cause) {
        release()
        throw cause
      }
    },
      message => {agentNotice.hidden = false; agentNotice.textContent = message},
      () => !disposed && !navigating && room === next,
      (from, to) => !findBar?.selected(from, to))
    showStatus("Synced", "synced")
  }
  function saveNow() {
    if (!room || navigating || disposed) return
    void flushDocumentBeforeNavigation().catch(error)
  }
  function saveShortcut(event: KeyboardEvent) {
    if (!room || event.isComposing || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s") return
    event.preventDefault()
    saveNow()
  }
  host.addEventListener("keydown", saveShortcut)
  async function flushDocumentBeforeNavigation() {
    if (surface?.view.composing || toolbar?.composing) throw new Error("Finish typing before leaving this document.")
    // A pending request may have captured only part of the current draft.
    while (room?.dirty && !disposed) await sync()
  }
  async function open(key: string) {
    picker.value = active
    if (!key || key === active || navigating || disposed) return
    navigating = true
    picker.disabled = true
    refresh.disabled = true
    newDatabase.disabled = true
    content.inert = true
    toolbar?.setInert(true)
    findBar?.setInert(true)
    let release: (() => void) | undefined
    try {
      release = await prepareDatabaseTransfer(repositoryId)
      await flushDocumentBeforeNavigation()
      if (disposed) return
      showStatus("Opening…")
      const next = key.startsWith("file:") ? await PaseoDocument.open(rpc, key.slice(5)) : null
      if (disposed) {next?.destroy(); return}
      release()
      release = undefined
      clear()
      active = key
      reopen.hidden = true
      title.textContent = next ? "" : key.slice(3) || "Workspace root"
      if (next) mountDocument(next)
      else {
        database.open({repositoryId, directoryPath: key.slice(3)})
        showStatus("")
      }
      onDocumentOpened?.(next?.path ?? null)
    } catch (cause) {error(cause)} finally {
      release?.()
      navigating = false
      content.inert = Boolean(sourceError)
      toolbar?.setInert(false)
      findBar?.setInert(false)
      picker.disabled = false
      refresh.disabled = false
      newDatabase.disabled = false
      picker.value = active
      schedule(1000)
    }
  }
  recover.onclick = () => {
    if (!room) return
    draft.value = room.source
    recovery.hidden = false
    reopen.hidden = false
    draft.focus()
    draft.select()
  }
  recovery.querySelector<HTMLButtonElement>(".close")!.onclick = () => {
    recovery.hidden = true
    draft.value = ""
  }
  reopen.onclick = async () => {
    const current = room
    if (!current || navigating) return
    navigating = true
    content.inert = true
    toolbar?.setInert(true)
    findBar?.setInert(true)
    reopen.disabled = true
    try {
      const next = await PaseoDocument.open(rpc, current.path)
      if (disposed) {next.destroy(); return}
      // Keep the latest full source available to copy, including outstanding
      // edits that belong to a room generation the daemon can no longer merge.
      draft.value = current.source
      clear()
      reportDirty(false)
      mountDocument(next)
      reopen.hidden = true
    } catch (cause) {error(cause)} finally {
      navigating = false
      content.inert = Boolean(sourceError)
      toolbar?.setInert(false)
      findBar?.setInert(false)
      reopen.disabled = false
      schedule(1000)
    }
  }
  newDatabase.onclick = () => {
    createForm.hidden = false
    createError.textContent = ""
    directory.focus()
  }
  createForm.querySelector<HTMLButtonElement>(".cancel")!.onclick = () => {
    createForm.hidden = true
    menuButton.focus()
  }
  directory.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {event.preventDefault(); create()}
  }
  createForm.querySelector<HTMLButtonElement>(".create")!.onclick = create
  function create() {
    if (createForm.inert || navigating) return
    const directoryPath = directory.value.trim()
    if (!directoryPath) {
      createError.textContent = "Enter a new folder name or a path inside an existing folder."
      directory.focus()
      return
    }
    createForm.inert = true
    createError.textContent = ""
    void (async () => {
      const created = await rpc<{directoryPath: string}>("createDatabase", {directoryPath})
      if (disposed) return
      createForm.hidden = true
      directory.value = ""
      await loadIndex()
      await open("db:" + created.directoryPath)
    })().catch(cause => {
      createError.textContent = cause instanceof Error ? cause.message : String(cause)
      createForm.hidden = false
    }).finally(() => {createForm.inert = false})
  }
  async function openAgent(agentId: string) {
    if (!room || navigating || disposed) return
    const owner = room
    navigating = true
    content.inert = true
    toolbar?.setInert(true)
    findBar?.setInert(true)
    reportAgentError("")
    let release: (() => void) | undefined
    try {
      release = await prepareDatabaseTransfer(repositoryId)
      // Opening the Paseo conversation can unmount this editor immediately.
      await flushDocumentBeforeNavigation()
      if (!disposed) await rpc("openAgent", {agentId})
    } catch (cause) {
      if (owner.dirty) error(cause)
      else reportAgentError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      release?.()
      navigating = false
      content.inert = Boolean(sourceError)
      toolbar?.setInert(false)
      findBar?.setInert(false)
      schedule(1000)
    }
  }
  /** What opening a link does: external URLs go to Paseo, workspace Markdown opens here. */
  function linkAction(href: string): {label: string; run(): void} | null {
    const target = href.trim()
    if (agentIdFromHref(target)) return {label: "Open agent", run: () => void openAgent(agentIdFromHref(target)!)}
    const external = target.startsWith("//") ? "https:" + target : target
    if (/^(https?:\/\/|mailto:)/i.test(external)) {
      return {label: "Open", run: () => {
        reportAgentError("")
        void rpc("openUrl", {url: external}).catch(cause => reportAgentError(cause instanceof Error ? cause.message : String(cause)))
      }}
    }
    const file = room ? linkedWorkspaceFile(room.path, target) : null
    if (file && index.files.includes(file)) return {label: "Open file", run: () => void open("file:" + file)}
    return null
  }
  // HtmlFrame blocks navigation. The host resolves agent references in this workspace.
  content.onclick = event => {
    const link = event.target instanceof Element ? event.target.closest("a[data-md-href]") : null
    if (!link || !room || !link.textContent?.startsWith("@")) return
    const href = link.getAttribute("data-md-href") ?? ""
    const agentId = agentIdFromHref(href)
    if (agentId) {
      event.preventDefault()
      void openAgent(agentId)
      return
    }
    const file = link.textContent.slice(1)
    if (!index.files.includes(file) || href !== relativeFileHref(room.path, file)) return
    event.preventDefault()
    void open("file:" + file)
  }
  picker.onchange = () => {void open(picker.value)}
  async function reload() {
    await loadIndex()
    if (database.target) await database.refresh()
    if (room) {
      await sync()
      await refreshTransferDatabases(repositoryId)
    }
    if (!disposed && !active) showStatus("")
  }
  refresh.onclick = () => {void reload().catch(error)}
  showStatus("Loading workspace…")
  if (initialPath) void open("file:" + initialPath)
  void loadIndex().then(() => {
    if (disposed || initialPath) return
    showStatus(!index.files.length && !index.databases.length ? "No Markdown documents or databases in this workspace." : "")
  }).catch(cause => {
    if (disposed) return
    showIndexWarnings([cause instanceof Error ? cause.message : String(cause), "Use Refresh to retry listing the workspace."])
    if (!initialPath) showStatus("Could not list the workspace.", "error")
  })
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (room?.dirty) {event.preventDefault(); event.returnValue = ""}
  }
  window.addEventListener("beforeunload", beforeUnload)
  return () => {
    disposed = true
    discussions.destroy()
    menu.destroy()
    host.removeEventListener("keydown", saveShortcut)
    window.removeEventListener("beforeunload", beforeUnload)
    clearTimeout(timer)
    // Let an already dispatched write finish, and flush edits typed during it.
    const closing = room
    room = undefined
    if (closing) {
      const flush = async () => {
        while (closing.dirty) await closing.sync(() => true, () => {})
        reportDirty(false)
      }
      try {if (sourceError) throw sourceError; surface?.assertCanSave(); void flush().catch(error).finally(() => closing.destroy())}
      catch {closing.destroy()}
    }
    clear()
    host.replaceChildren()
    host.classList.remove("paseo-editor")
  }
}
