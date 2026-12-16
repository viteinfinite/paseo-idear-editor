import {registerTransferDatabaseView} from "./transfer-lifecycle.js"
import {PLUGIN_BODY_PATCH_META} from "../editor/plugin-body-patch.js"
import type {Node as ProseMirrorNode} from "prosemirror-model"
import {closeHistory} from "prosemirror-history"
import type {EditorView, NodeView} from "prosemirror-view"
import {FILE_DATABASE_VIEW_PLUGIN_ID, parseFileDatabaseViewConfig, type FileDatabaseViewConfig} from "../plugins/file-database-view.js"
import {resolveDatabaseBinding, relativeDatabaseReference, type DatabaseDocumentTarget} from "./binding.js"
import {databaseViewData} from "./data.js"
import {patchDatabasePluginSource} from "./plugin-source.js"
import {createDatabaseView, type DatabaseView} from "./view.js"
import type {DatabaseFolderPicker} from "./database-picker.js"
import type {FileDatabaseApi, DatabaseChangeKind} from "../file-database-api.js"
import type {DatabaseTarget} from "./standalone.js"

export interface DatabaseNodeViewHost {
  document: DatabaseDocumentTarget
  api(target: DatabaseTarget): FileDatabaseApi
  chooseDatabase(repositoryId: string, initialDirectory?: string): DatabaseFolderPicker
  openRecord(target: DatabaseTarget, id: string): void
  refreshSidebar(target: DatabaseTarget, kind: Exclude<DatabaseChangeKind, "records">): void | Promise<void>
}

/** One source-bound atomic block. Its document identity belongs to its owning surface. */
export class DatabaseNodeView implements NodeView {
  readonly dom: HTMLElement
  private node: ProseMirrorNode
  private databaseView: DatabaseView | null = null
  private picker: DatabaseFolderPicker | null = null
  private generation = 0
  private disposed = false
  private releaseTransferView: () => void
  private readonly editability: MutationObserver

  constructor(node: ProseMirrorNode, private readonly view: EditorView,
    private readonly getPos: () => number | undefined, private readonly host: DatabaseNodeViewHost) {
    this.node = node
    this.dom = document.createElement("div")
    this.dom.className = "database-plugin database-embedded"
    this.dom.contentEditable = "false"
    this.dom.dataset.editorInteractive = "true"
    this.dom.dataset.pluginId = node.attrs.pluginId
    this.editability = new MutationObserver(() => {
      this.databaseView?.refreshControls()
      for (const button of this.dom.querySelectorAll<HTMLButtonElement>(".database-choose-button")) button.disabled = !this.view.editable
    })
    this.editability.observe(view.dom, {attributes: true, attributeFilter: ["contenteditable"]})
    this.render()
    this.releaseTransferView = registerTransferDatabaseView(host.document.repositoryId, {
      element: this.dom,
      settleEdits: () => this.databaseView?.settleEdits() ?? Promise.resolve(true),
      freeze: value => this.databaseView?.freeze(value),
      refresh: () => {if (!this.disposed) this.render()},
    })
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type.name !== "plugin_block") return false
    if (node.attrs.raw === this.node.attrs.raw && node.attrs.state === this.node.attrs.state && node.attrs.pluginId === this.node.attrs.pluginId) {
      this.node = node
      return true
    }
    if (this.databaseView && this.node.attrs.state === "known" && node.attrs.state === "known" && node.attrs.pluginId === FILE_DATABASE_VIEW_PLUGIN_ID) {
      try {
        const previous = parseFileDatabaseViewConfig(this.node.attrs.body)
        const next = parseFileDatabaseViewConfig(node.attrs.body)
        if (previous.database === next.database && previous.title === next.title) {
          this.node = node
          this.dom.dataset.pluginAttrs = JSON.stringify(node.attrs)
          this.databaseView.setConfiguration(next)
          return true
        }
      } catch { /* Invalid source must return to the ordinary fallback. */ }
    }
    this.node = node
    this.dom.dataset.pluginId = node.attrs.pluginId
    this.render()
    return true
  }

  private render(): void {
    ++this.generation
    this.picker?.dispose()
    this.picker = null
    this.databaseView?.destroy()
    this.databaseView = null
    this.dom.replaceChildren()
    this.dom.dataset.pluginAttrs = JSON.stringify(this.node.attrs)
    if (this.node.attrs.pluginId !== FILE_DATABASE_VIEW_PLUGIN_ID || this.node.attrs.state !== "known") {
      this.fallback(this.node.attrs.state === "incomplete" ? "Incomplete plugin block" : "Unsupported or invalid plugin block")
      return
    }
    let config: FileDatabaseViewConfig
    try {
      config = parseFileDatabaseViewConfig(this.node.attrs.body)
    } catch (error) {
      this.fallback(message(error))
      return
    }
    this.dom.dataset.databaseReference = config.database
    let target: DatabaseTarget
    try {
      target = resolveDatabaseBinding(this.host.document, config.database)
    } catch (error) {
      this.showBindingError(message(error))
      return
    }
    const data = databaseViewData(target, this.host.api(target))
    this.databaseView = createDatabaseView({
      api: data.api,
      subscribe: data.subscribe,
      title: config.title,
      presentation: config.view,
      groupBy: config.groupBy,
      groupOrder: config.groupOrder,
      onGroupingChange: (groupBy, groupOrder) => this.patch({groupBy, groupOrder}),
      canMutate: () => this.view.editable,
      onPresentationChange: presentation => this.patch({view: presentation}),
      openRecord: id => this.host.openRecord(target, id),
      onRefresh: kind => this.host.refreshSidebar(target, kind),
    })
    const repair = this.chooseButton(target.directoryPath)
    repair.className = "database-choose-button"
    this.dom.append(this.databaseView.element, repair)
    void this.databaseView.refresh()
  }

  private fallback(reason: string): void {
    const summary = document.createElement("p")
    summary.textContent = reason
    const source = document.createElement("pre")
    source.textContent = this.node.attrs.raw
    this.dom.append(summary, source)
  }

  private showBindingError(reason: string): void {
    const notice = document.createElement("p")
    notice.setAttribute("role", "alert")
    notice.textContent = reason
    this.dom.append(notice, this.chooseButton())
  }

  private chooseButton(initialDirectory?: string): HTMLButtonElement {
    const choose = document.createElement("button")
    choose.type = "button"
    choose.textContent = "Choose database"
    choose.className = "database-choose-button"
    choose.disabled = !this.view.editable
    choose.addEventListener("click", () => {
      if (this.disposed || !this.view.editable || this.picker) return
      const requested = this.generation
      let picker: DatabaseFolderPicker
      try {
        picker = this.host.chooseDatabase(this.host.document.repositoryId, initialDirectory)
      } catch (error) {
        this.showNotice(message(error))
        return
      }
      this.picker = picker
      this.dom.append(picker.element)
      void picker.result.then(directoryPath => {
        if (this.disposed || requested !== this.generation || this.picker !== picker) return
        this.picker = null
        picker.dispose()
        if (directoryPath !== null) {
          try {
            this.patch({database: relativeDatabaseReference(this.host.document.relativePath, directoryPath)})
          } catch (error) {
            this.showNotice(message(error))
          }
        }
        const nextChoose = this.dom.querySelector<HTMLButtonElement>(".database-choose-button")
        nextChoose?.focus()
      }).catch(error => {
        if (this.disposed || requested !== this.generation || this.picker !== picker) return
        this.picker = null
        picker.dispose()
        this.showNotice(message(error))
        choose.focus()
      })
    })
    return choose
  }

  private showNotice(text: string): void {
    const notice = document.createElement("p")
    notice.setAttribute("role", "alert")
    notice.textContent = text
    this.dom.append(notice)
  }

  private patch(change: Partial<Pick<FileDatabaseViewConfig, "database" | "view" | "groupBy" | "groupOrder">>): void {
    if (this.disposed || !this.view.editable) return
    const position = this.getPos()
    if (position === undefined) return
    const current = this.view.state.doc.nodeAt(position)
    // PM may reuse an equivalent NodeView without calling update after source reload.
    if (!current || !current.eq(this.node)) return
    this.node = current
    const source = patchDatabasePluginSource(current.attrs.raw, change)
    const transaction = closeHistory(this.view.state.tr).setNodeMarkup(position, undefined, {
      ...this.node.attrs, raw: source.raw, body: source.body, state: "known",
    })
    transaction.setMeta(PLUGIN_BODY_PATCH_META, position)
    this.view.dispatch(transaction)
    this.view.dispatch(closeHistory(this.view.state.tr))
  }

  stopEvent(event: Event): boolean {
    if (event instanceof DragEvent && event.target instanceof Node && this.dom.contains(event.target)) return true
    if (event.target instanceof Element && event.target.closest("[data-database-editor]")) return true
    if (event instanceof KeyboardEvent && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") return false
    return event.target instanceof Element && Boolean(event.target.closest("button, select, input, [role=dialog], [role=grid]"))
  }

  ignoreMutation(): boolean {return true}
  selectNode(): void {this.dom.classList.add("ProseMirror-selectednode")}
  deselectNode(): void {this.dom.classList.remove("ProseMirror-selectednode")}
  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    this.releaseTransferView()
    this.editability.disconnect()
    ++this.generation
    this.picker?.dispose()
    this.databaseView?.destroy()
  }
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
