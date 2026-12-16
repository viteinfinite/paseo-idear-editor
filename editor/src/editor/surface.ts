import {documentPresencePlugin} from "../agent-collaboration/document-presence.js"
import {PLUGIN_BODY_PATCH_META, inheritPluginBodyProjection} from "./plugin-body-patch.js"
import {defaultEditorSettings, type EditorSettings} from "./settings.js"
import {BlockDragController} from "./block-drag.js"
import {DragGuard} from "./drag-guard.js"
import {TableHandles} from "./table/handles.js"
import {CodeBlockView, codeCaretPlugin} from "./code-block-view.js"
import {BlockActions, type BlockTarget} from "./block-actions.js"
import {baseKeymap} from "prosemirror-commands"
import {history, redo, undo} from "prosemirror-history"
import {InputRule, inputRules, textblockTypeInputRule, wrappingInputRule} from "prosemirror-inputrules"
import {keymap} from "prosemirror-keymap"
import {EditorState, Plugin, Selection, TextSelection, type Transaction} from "prosemirror-state"
import type {Node as ProseMirrorNode} from "prosemirror-model"
import {Decoration, DecorationSet, EditorView, type NodeView} from "prosemirror-view"
import {TableView, tableEditing} from "prosemirror-tables"
import type {MarkdownBlockPlugin} from "../markdown-document.js"
import {parseMarkdown, type ParsedDocument, type SourceProjection} from "./parse.js"
import {schema} from "./schema.js"
import {serialize} from "./serialize.js"
import {selectionSourceContext} from "../selection-context/source-location.js"
import {exitCodeBlock, trailingParagraphPlugin} from "./trailing-paragraph.js"
import {tableKeymap} from "./table/keymap.js"
import {cellPaste} from "./table/paste.js"
import {gfmTablePaste, insertTable, paragraphsOf, pipeRowToTable} from "./table/insert.js"
import {clipboardPolicy} from "./clipboard.js"
import {gfmTableShape} from "./table/normalize.js"
import {structuralHistoryBoundary} from "./table/structure.js"
import {search as searchPlugin} from "./find-replace/search.js"
import type {MarkdownStyleProfile} from "./style-profile.js"
import {listKeymap, setBlockTypeCommand, taskFromInput, toggleInlineMark, type BlockTypeName, type InlineMarkName} from "./commands.js"
import {frontmatterEditing} from "./frontmatter/editing.js"
import {assertFrontmatterCanSave, isFrontmatter} from "./frontmatter/source.js"
import {FrontmatterView} from "./frontmatter/view.js"

/** Columns never shrink below this, so a wide table scrolls inside its block instead. */
const TABLE_CELL_MIN_WIDTH = 96

export interface MarkdownSurfaceOptions {
  source: string
  settings?: EditorSettings
  plugins?: readonly MarkdownBlockPlugin[]
  onChange?: (source: string, transaction: Transaction) => void
  pluginNodeView?: (node: ProseMirrorNode, view: EditorView, getPos: () => number | undefined) => NodeView
  onSelectionChange?: () => void
}

/**
 * One ProseMirror host backed by Markdown bytes. The view owns DOM selection,
 * composition and history; this class owns the source projection needed to
 * serialize those transactions without rewriting untouched blocks.
 */
export class MarkdownSurface {
  readonly view: EditorView
  readonly blocks: BlockActions
  private readonly blockDrag: BlockDragController | undefined
  private readonly tableHandles: TableHandles | undefined
  /** Block drags and table row/column drags share it: one drag at a time. */
  private readonly dragGuard: DragGuard
  private sourceOf: SourceProjection
  private profile: MarkdownStyleProfile
  private readonly plugins: readonly MarkdownBlockPlugin[]
  private readonly onChange: ((source: string, transaction: Transaction) => void) | undefined
  private readonly onSelectionChange: (() => void) | undefined
  private selectedBlockTargets: readonly BlockTarget[] = []
  private draggedBlockTargets: readonly BlockTarget[] = []
  private contentRevision = 0
  private diskReplacementRevision = -1

  constructor(host: HTMLElement, options: MarkdownSurfaceOptions) {
    this.plugins = options.plugins ?? []
    this.onChange = options.onChange
    this.onSelectionChange = options.onSelectionChange
    this.dragGuard = new DragGuard(window, () => {
      if (this.blockDrag) this.blockDrag.escape()
      else {
        this.blocks.clearSelection()
        this.showSelectedBlocks([])
      }
    })
    const parsed = parseMarkdown(options.source, {plugins: this.plugins})
    this.sourceOf = parsed.sourceOf
    this.profile = parsed.profile
    this.blocks = new BlockActions(() => this.view.state, (transaction) => this.view.dispatch(transaction))
    this.view = new EditorView(host, {
      state: this.createState(parsed),
      attributes: {class: "wysiwyg-editor", spellcheck: "true"},
      nodeViews: {
        code_block: (node, view, getPos) => new CodeBlockView(node, view, getPos),
        horizontal_rule: (node) => new ThematicBreakView(node),
        list_item: (node, view, getPos) => new TaskItemView(node, view, getPos),
        source_atom: (node) => new LockedAtomView(node),
        plugin_block: (node, view, getPos) => options.pluginNodeView?.(node, view, getPos) ?? new LockedAtomView(node),
        table: (node, view, getPos) => isFrontmatter(node) ? new FrontmatterView(node, view, getPos, TABLE_CELL_MIN_WIDTH) : new TableView(node, TABLE_CELL_MIN_WIDTH),
      },
      dispatchTransaction: (transaction) => this.dispatch(transaction),
    })
    const scroller = host.closest<HTMLElement>(".document-scroll")
    if (scroller) this.blockDrag = new BlockDragController(this.view, this.blocks, scroller,
      targets => this.showSelectedBlocks(targets), targets => this.showDraggedBlocks(targets),
      (options.settings ?? defaultEditorSettings()).interaction, this.dragGuard)
    if (scroller) this.tableHandles = new TableHandles(this.view, scroller, this.dragGuard, (options.settings ?? defaultEditorSettings()).interaction)
    this.setSettings(options.settings ?? defaultEditorSettings())
  }

  /** Cached documents retain their editor state, but only the active surface owns overlays. */
  setActive(active: boolean): void {
    this.blockDrag?.setActive(active)
    this.tableHandles?.setActive(active)
  }

  setSettings(settings: EditorSettings): void {
    this.view.dom.dataset.blockHandles = settings.interaction.blockHandles
    this.blockDrag?.setInteraction(settings.interaction)
    this.tableHandles?.setInteraction(settings.interaction)
  }

  get source(): string {
    return serialize(this.view.state.doc, this.sourceOf, this.profile).source
  }

  selectionSourceContext(from: number, to: number) {
    return selectionSourceContext(this.view.state.doc, serialize(this.view.state.doc, this.sourceOf, this.profile), from, to)
  }

  assertCanSave(): void {assertFrontmatterCanSave(this.view.state.doc)}

  /** Monotonic token for staged UI that must detect any source edit. */
  get revision(): number {
    return this.contentRevision
  }

  get lastDiskReplacementRevision(): number {return this.diskReplacementRevision}

  focus(): void {
    this.view.focus()
  }

  refreshBlockSelection(): void {
    const targets = this.blocks.selectedTargets()
    this.blockDrag?.syncSelection(targets)
    this.showSelectedBlocks(targets)
  }

  markCommand(name: InlineMarkName) {
    const type = schema.marks[name]
    const attrs = name === "strong"
      ? {marker: this.profile.strong}
      : name === "em"
        ? {marker: this.profile.emphasis}
        : name === "code"
          ? (state: EditorState) => ({marker: codeMarkerFor(state.doc.textBetween(state.selection.from, state.selection.to))})
          : undefined
    return toggleInlineMark(type, attrs)
  }

  blockCommand(name: BlockTypeName) {
    return setBlockTypeCommand(name, this.profile)
  }

  /** Toolbar "Table": three columns, a header and one body row. */
  tableCommand() {
    return insertTable()
  }

  destroy(): void {
    this.blockDrag?.destroy()
    this.tableHandles?.destroy()
    this.dragGuard.destroy()
    this.view.destroy()
  }

  replaceSource(source: string, origin: "local" | "disk" | "peer" = "local"): void {
    this.contentRevision++
    if (origin === "disk") this.diskReplacementRevision = this.contentRevision
    this.blockDrag?.invalidate()
    this.tableHandles?.invalidate()
    const parsed = parseMarkdown(source, {plugins: this.plugins})
    this.sourceOf = parsed.sourceOf
    this.profile = parsed.profile
    let state = this.createState(parsed)
    if (origin === "peer") {
      const previous = this.view.state
      const start = previous.doc.content.findDiffStart(parsed.doc.content)
      const end = previous.doc.content.findDiffEnd(parsed.doc.content)
      const mapCursor = (pos: number) => {
        if (start === null || !end || pos < start) return pos
        const shifted = pos + parsed.doc.content.size - previous.doc.content.size
        return pos >= end.a ? shifted : Math.min(pos, end.b)
      }
      const resolve = (pos: number) => parsed.doc.resolve(Math.max(0, Math.min(parsed.doc.content.size, mapCursor(pos))))
      const selection = previous.selection instanceof TextSelection
        ? TextSelection.between(resolve(previous.selection.anchor), resolve(previous.selection.head))
        : Selection.near(resolve(previous.selection.head))
      state = state.apply(state.tr.setSelection(selection))
    }
    this.view.updateState(state)
    this.blockDrag?.refresh()
  }

  /** Selection and drag feedback stay view-owned so ProseMirror reconciles its node DOM. */
  private showSelectedBlocks(targets: readonly BlockTarget[]): void {
    this.selectedBlockTargets = targets
    this.updateBlockDecorations()
    this.onSelectionChange?.()
  }

  private showDraggedBlocks(targets: readonly BlockTarget[]): void {
    this.draggedBlockTargets = targets
    this.updateBlockDecorations()
  }

  private updateBlockDecorations(): void {
    this.view.setProps({decorations: state => {
      const classes = new Map<string, {position: number; end: number; names: string[]}>()
      const add = (target: BlockTarget, name: string) => {
        if (target.position < 0 || target.end > state.doc.content.size) return
        const key = `${target.position}:${target.end}`
        const entry = classes.get(key) ?? {position: target.position, end: target.end, names: []}
        if (!entry.names.includes(name)) entry.names.push(name)
        classes.set(key, entry)
      }
      this.selectedBlockTargets.forEach(target => add(target, "block-selection-selected"))
      this.draggedBlockTargets.forEach(target => add(target, "block-drag-source"))
      const decorations = [...classes.values()].map(entry =>
        Decoration.node(entry.position, entry.end, {class: entry.names.join(" ")}))
      return decorations.length ? DecorationSet.create(state.doc, decorations) : DecorationSet.empty
    }})
  }

  private createState(parsed: ParsedDocument): EditorState {
    const fileParagraphs = paragraphsOf(parsed.doc)
    return EditorState.create({
      schema,
      doc: parsed.doc,
      plugins: [
        history(),
        documentPresencePlugin,
        searchPlugin(),
        trailingParagraphPlugin(),
        frontmatterEditing(),
        inputRules({rules: [
          textblockTypeInputRule(/^(#{1,6})\s$/u, schema.nodes.heading, (match) => ({level: match[1].length, style: "atx"})),
          wrappingInputRule(/^\s*([-+*])\s$/u, schema.nodes.bullet_list, (match) => ({marker: match[1]})),
          wrappingInputRule(/^\s*(\d+)([.)])\s$/u, schema.nodes.ordered_list, (match) => ({order: Number(match[1]), delimiter: match[2]})),
          new InputRule(/^\[([ xX])\]\s$/u, taskFromInput),
        ]}),
        // After trailingParagraphPlugin: its appended paragraph must join a
        // structural edit's undo step before this plugin closes the group.
        structuralHistoryBoundary(),
        tableKeymap(),
        // Only typed pipe rows convert; paragraphs read from the file split as usual.
        keymap({"Enter": pipeRowToTable((paragraph) => fileParagraphs.has(paragraph))}),
        clipboardPolicy(schema),
        gfmTablePaste(() => this.profile.lineEnding),
        cellPaste(),
        listKeymap(schema.nodes.list_item),
        keymap({
          "Mod-b": this.markCommand("strong"),
          "Mod-i": this.markCommand("em"),
          "Mod-Shift-s": this.markCommand("strikethrough"),
          "Mod-`": this.markCommand("code"),
          "Mod-z": undo,
          "Shift-Mod-z": redo,
          "Mod-y": redo,
          "Mod-Enter": exitCodeBlock,
        }),
        keymap(baseKeymap),
        gfmTableShape(),
        tableEditing({allowTableNodeSelection: true}),
        codeCaretPlugin(),
        new Plugin({view: () => ({update: (_view, previous) => {
          if (!previous.selection.eq(this.view.state.selection)) this.onSelectionChange?.()
        }})}),
      ],
    })
  }

  private dispatch(transaction: Transaction): void {
    const pluginPosition = transaction.getMeta(PLUGIN_BODY_PATCH_META) as number | undefined
    const previousPlugin = pluginPosition === undefined ? null : this.view.state.doc.nodeAt(pluginPosition)
    if (transaction.docChanged) this.blockDrag?.invalidate()
    // Appended transactions (normalizer, trailing paragraph) can move positions too.
    const {state, transactions} = this.view.state.applyTransaction(transaction)
    if (pluginPosition !== undefined) {
      const updatedPosition = transactions.reduce((position, applied) => applied.mapping.map(position), pluginPosition)
      inheritPluginBodyProjection(this.sourceOf, previousPlugin, state.doc.nodeAt(updatedPosition))
    }
    this.view.updateState(state)
    this.blockDrag?.refresh()
    this.tableHandles?.update(transactions)
    if (transaction.docChanged) {
      this.contentRevision++
      this.onChange?.(serialize(state.doc, this.sourceOf, this.profile).source, transaction)
    }
  }
}

function codeMarkerFor(text: string): string {
  const longestRun = Math.max(0, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length))
  return "`".repeat(longestRun + 1)
}

class LockedAtomView implements NodeView {
  readonly dom: HTMLElement
  private readonly kind: string

  constructor(node: ProseMirrorNode) {
    this.kind = node.type.name
    this.dom = this.createDOM(node)
  }

  update(node: ProseMirrorNode): boolean {
    const swapsElement = node.type.name === "source_atom"
      && (node.attrs.kind === "frontmatter") !== (this.dom.tagName === "DIV")
    if (node.type.name !== this.kind || swapsElement) return false
    const replacement = this.createDOM(node)
    this.dom.replaceChildren(...replacement.childNodes)
    this.dom.className = replacement.className
    if (node.type.name === "source_atom") this.dom.dataset.atomKind = node.attrs.kind
    return true
  }

  stopEvent(): boolean {
    return true
  }

  ignoreMutation(): boolean {
    return true
  }

  selectNode(): void {
    this.dom.classList.add("ProseMirror-selectednode")
  }

  deselectNode(): void {
    this.dom.classList.remove("ProseMirror-selectednode")
  }

  private createDOM(node: ProseMirrorNode): HTMLElement {
    const frontmatter = node.type.name === "source_atom" && node.attrs.kind === "frontmatter"
    const dom = document.createElement(node.type.name === "plugin_block" || frontmatter ? "div" : "pre")
    dom.className = node.type.name === "plugin_block"
      ? "database-plugin"
      : frontmatter ? "frontmatter-presence" : "source-atom"
    dom.contentEditable = "false"
    if (node.type.name === "source_atom") {
      dom.dataset.atomKind = node.attrs.kind
      dom.setAttribute("aria-readonly", "true")
    }

    if (frontmatter) {
      dom.setAttribute("role", "note")
      const icon = document.createElement("span")
      icon.className = "lock-icon"
      icon.textContent = "\u25c7"
      const label = document.createElement("span")
      label.textContent = node.attrs.error || "Frontmatter preserved as source"
      const raw = document.createElement("pre")
      raw.className = "frontmatter-raw"
      raw.textContent = node.attrs.raw
      dom.className = "frontmatter-fallback"
      dom.append(label, raw)
    } else if (node.type.name === "source_atom") {
      dom.dataset.atomKind = node.attrs.kind
      dom.textContent = node.attrs.raw
    } else {
      dom.textContent = "Embedded view"
    }
    return dom
  }
}

class ThematicBreakView implements NodeView {
  readonly dom: HTMLDivElement

  constructor(node: ProseMirrorNode) {
    this.dom = document.createElement("div")
    this.dom.className = "thematic-break"
    this.dom.contentEditable = "false"
    this.dom.setAttribute("role", "separator")
    this.dom.append(document.createElement("hr"))
    this.update(node)
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type !== schema.nodes.horizontal_rule) return false
    this.dom.dataset.sourceSpelling = node.attrs.spelling
    return true
  }

  stopEvent(): boolean {
    return true
  }

  ignoreMutation(): boolean {
    return true
  }

  selectNode(): void {
    this.dom.classList.add("ProseMirror-selectednode")
  }

  deselectNode(): void {
    this.dom.classList.remove("ProseMirror-selectednode")
  }
}

class TaskItemView implements NodeView {
  readonly dom: HTMLLIElement
  readonly contentDOM: HTMLDivElement
  private checkbox: HTMLInputElement | null = null
  private checkboxTarget: HTMLLabelElement | null = null

  constructor(node: ProseMirrorNode, private readonly view: EditorView, private readonly getPos: () => number | undefined) {
    this.dom = document.createElement("li")
    this.dom.className = "rich-item"
    this.contentDOM = document.createElement("div")
    this.dom.append(this.contentDOM)
    this.render(node)
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type !== schema.nodes.list_item) return false
    this.render(node)
    return true
  }

  private render(node: ProseMirrorNode): void {
    const task = node.attrs.task as boolean | null
    this.dom.classList.toggle("rich-task", task !== null)
    if (task === null) {
      this.dom.removeAttribute("data-task")
      this.checkboxTarget?.remove()
      this.checkboxTarget = null
      this.checkbox = null
      return
    }

    this.dom.dataset.task = task ? "checked" : "unchecked"
    if (!this.checkbox) {
      const checkbox = document.createElement("input")
      checkbox.type = "checkbox"
      checkbox.addEventListener("change", () => {
        const position = this.getPos()
        if (position === undefined) return
        this.view.dispatch(this.view.state.tr.setNodeAttribute(position, "task", checkbox.checked))
      })
      const target = document.createElement("label")
      target.className = "task-checkbox-target"
      target.contentEditable = "false"
      target.append(checkbox)
      this.dom.insertBefore(target, this.contentDOM)
      this.checkboxTarget = target
      this.checkbox = checkbox
    }
    this.checkbox.checked = task
    this.checkbox.setAttribute("aria-label", task ? "Mark task incomplete" : "Mark task complete")
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof Node && Boolean(this.checkboxTarget?.contains(event.target))
  }
}
