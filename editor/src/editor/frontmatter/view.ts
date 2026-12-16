import type {Node} from "prosemirror-model"
import {TableView} from "prosemirror-tables"
import type {EditorView, ViewMutationRecord} from "prosemirror-view"
import {addRowAt} from "../table/structure.js"
import {frontmatterError, isFrontmatter} from "./source.js"

/** PM owns every cell; only the status and add-property button are outside contentDOM. */
export class FrontmatterView extends TableView {
  private readonly status = document.createElement("div")
  private readonly notice = document.createElement("div")
  private readonly add = document.createElement("button")

  constructor(node: Node, private readonly view: EditorView, private readonly getPos: () => number | undefined, width: number) {
    super(node, width)
    this.dom.classList.add("frontmatter-grid")
    this.table.setAttribute("aria-label", "YAML frontmatter")
    this.status.className = "frontmatter-status"
    this.status.contentEditable = "false"
    this.status.setAttribute("role", "status")
    this.notice.className = "frontmatter-operation-notice"
    this.notice.contentEditable = "false"
    this.notice.setAttribute("role", "status")
    this.add.className = "frontmatter-add-property"
    this.add.type = "button"
    this.add.contentEditable = "false"
    this.add.textContent = "+ Add property"
    this.add.addEventListener("mousedown", event => event.preventDefault())
    this.add.addEventListener("click", () => {
      const pos = this.getPos()
      if (pos === undefined || !this.view.editable) return
      const table = this.view.state.doc.nodeAt(pos)
      if (!table || !isFrontmatter(table)) return
      addRowAt(pos, table.childCount)(this.view.state, this.view.dispatch)
      this.view.focus()
    })
    this.dom.append(this.status, this.notice, this.add)
    this.renderStatus(node)
  }

  override update(node: Node): boolean {
    if (!isFrontmatter(node) || !super.update(node)) return false
    this.renderStatus(node)
    return true
  }

  private renderStatus(node: Node): void {
    const error = frontmatterError(node)
    this.status.textContent = error ? `Invalid YAML draft — ${error}` : ""
    this.status.classList.toggle("error", !!error)
    this.table.setAttribute("aria-invalid", String(!!error))
  }

  stopEvent(event: Event): boolean {return event.target instanceof globalThis.Node && this.add.contains(event.target)}

  override ignoreMutation(mutation: ViewMutationRecord): boolean {
    return (mutation.type === "attributes" && mutation.target === this.dom)
      || this.status.contains(mutation.target) || this.notice.contains(mutation.target) || this.add.contains(mutation.target) || super.ignoreMutation(mutation)
  }
}
