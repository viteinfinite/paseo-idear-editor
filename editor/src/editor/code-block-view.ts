import type {Node as ProseMirrorNode} from "prosemirror-model"
import {Plugin, TextSelection} from "prosemirror-state"
import {Decoration, DecorationSet, type EditorView, type NodeView, type ViewMutationRecord} from "prosemirror-view"
import {createOutlineIcon, type OutlineIconElement} from "../outline-icon.js"

const COPY_ICON: readonly OutlineIconElement[] = [
  ["rect", {x: "8", y: "8", width: "12", height: "12", rx: "2"}],
  ["path", {d: "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"}],
]
const CHECK_ICON: readonly OutlineIconElement[] = [["polyline", {points: "5 12.5 10 17 19 7"}]]
/** How long "Copied" or "Copy failed" stays before the button resets. */
const FEEDBACK_MS = 1500

/**
 * Lines the block shows. The model body excludes the newline before the
 * closing fence, so "a\nb" is two lines and a body ending in "\n" really has
 * an empty last line (ProseMirror renders it with a trailing break).
 */
export function codeLineCount(text: string): number {
  let count = 1
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) count++
  return count
}

/** One number per line, newline separated, for a `white-space: pre` gutter. */
export function gutterText(count: number): string {
  return Array.from({length: count}, (_, index) => String(index + 1)).join("\n")
}

/** The language word of a fence info string (`ts title="x"` shows `ts`). */
export function infoLabel(info: string): string {
  return info.trim().split(/\s+/u)[0] ?? ""
}

/**
 * The text the copy button writes. An unclosed fence at the end of a file
 * keeps the file's final newline in its body; that newline ends the last
 * line, it is not code.
 */
export function codeToCopy(text: string, closed: boolean): string {
  return closed ? text : text.replace(/\r?\n$/u, "")
}

/** Whether an update must recount lines: only when the block's text changed. */
export function needsRecount(previous: ProseMirrorNode, next: ProseMirrorNode): boolean {
  return previous !== next && !next.content.eq(previous.content)
}

/** Offset in `text` where line `index` (0-based, clamped) starts. */
export function lineStartOffset(text: string, index: number): number {
  let offset = 0
  for (let line = 0; line < index; line++) {
    const next = text.indexOf("\n", offset)
    if (next < 0) break
    offset = next + 1
  }
  return offset
}

export interface CopyEnvironment {
  /** `navigator.clipboard`, when the browser exposes it. */
  clipboard?: Pick<Clipboard, "writeText">
  /** The legacy path, used when the Clipboard API is missing or refuses. */
  fallback: (text: string) => boolean
}

/** Writes `text` to the clipboard; resolves false only when every path failed. */
export async function copyCodeText(text: string, environment: CopyEnvironment): Promise<boolean> {
  if (environment.clipboard) {
    try {
      await environment.clipboard.writeText(text)
      return true
    } catch {
      // Denied or document not focused: the legacy path may still work.
    }
  }
  try {
    return environment.fallback(text)
  } catch {
    return false
  }
}

/**
 * The legacy copy command with a one-shot capture listener that supplies the
 * text. Nothing is selected or focused, so the editor keeps its selection; the
 * listener stops the event before ProseMirror's own copy handler sees it.
 */
function legacyCopy(text: string): boolean {
  let written = false
  const supply = (event: ClipboardEvent) => {
    if (!event.clipboardData) return
    event.clipboardData.setData("text/plain", text)
    event.preventDefault()
    event.stopImmediatePropagation()
    written = true
  }
  window.addEventListener("copy", supply, {capture: true, once: true})
  try {
    return document.execCommand("copy") && written
  } finally {
    window.removeEventListener("copy", supply, {capture: true})
  }
}

/**
 * A fenced code block drawn as one panel: a line-number gutter beside the
 * editable `<code>`, and a corner holding the language label and a copy
 * button. Gutter and corner sit outside `contentDOM` and are
 * `contenteditable=false`, so they never enter the model, the selection, the
 * clipboard (copies use the schema's `toDOM`) or the serializer; text input
 * and IME only ever touch the `<code>` text. The button copies the node's
 * text, never the DOM, so it cannot pick up line numbers.
 */
export class CodeBlockView implements NodeView {
  readonly dom: HTMLPreElement
  readonly contentDOM: HTMLElement
  private readonly gutter: HTMLSpanElement
  private readonly corner: HTMLSpanElement
  private readonly label: HTMLSpanElement
  private readonly copyButton: HTMLButtonElement
  private readonly status: HTMLSpanElement
  private node: ProseMirrorNode
  private lines = 0
  private destroyed = false
  private feedbackTimer: ReturnType<typeof setTimeout> | undefined
  private announceFrame: number | undefined

  constructor(node: ProseMirrorNode, private readonly view: EditorView, private readonly getPos: () => number | undefined) {
    this.node = node
    this.dom = document.createElement("pre")
    this.dom.className = "rich-block rich-code"
    this.gutter = document.createElement("span")
    this.gutter.className = "code-gutter"
    this.gutter.contentEditable = "false"
    this.gutter.setAttribute("aria-hidden", "true")
    this.gutter.addEventListener("mousedown", (event) => this.caretToLine(event))
    this.contentDOM = document.createElement("code")
    this.corner = document.createElement("span")
    this.corner.className = "code-actions"
    this.corner.contentEditable = "false"
    this.label = document.createElement("span")
    this.label.className = "code-info"
    this.copyButton = document.createElement("button")
    this.copyButton.type = "button"
    this.copyButton.className = "code-copy"
    // Out of the Tab order: Tab in the text must not land on a hidden button.
    this.copyButton.tabIndex = -1
    this.copyButton.setAttribute("aria-label", "Copy code")
    this.copyButton.title = "Copy code"
    this.copyButton.append(createOutlineIcon(COPY_ICON, "code-copy-icon"), createOutlineIcon(CHECK_ICON, "code-copied-icon"))
    // A press never takes focus, so the editor keeps its caret and selection.
    this.copyButton.addEventListener("mousedown", (event) => event.preventDefault())
    this.copyButton.addEventListener("click", () => void this.copy())
    this.status = document.createElement("span")
    this.status.className = "code-copy-status"
    this.status.setAttribute("role", "status")
    this.status.setAttribute("aria-live", "polite")
    this.corner.append(this.label, this.copyButton, this.status)
    this.dom.append(this.gutter, this.contentDOM, this.corner)
    this.render(node, true)
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type.name !== "code_block") return false
    this.render(node, false)
    return true
  }

  /** The gutter, the corner and the panel's own attributes are this view's writes. */
  ignoreMutation(mutation: ViewMutationRecord): boolean {
    if (mutation.type === "selection") return false
    if (mutation.type === "attributes" && mutation.target === this.dom) return true
    return this.gutter.contains(mutation.target) || this.corner.contains(mutation.target)
  }

  /** Presses and keys on the gutter or button are theirs: Enter must not split the code. */
  stopEvent(event: Event): boolean {
    return event.target instanceof Node && (this.corner.contains(event.target) || this.gutter.contains(event.target))
  }

  destroy(): void {
    this.destroyed = true
    clearTimeout(this.feedbackTimer)
    if (this.announceFrame !== undefined) cancelAnimationFrame(this.announceFrame)
  }

  /** A press on a line number puts the caret at the start of that line. */
  private caretToLine(event: MouseEvent): void {
    event.preventDefault()
    const position = this.getPos()
    if (position === undefined) return
    const style = getComputedStyle(this.contentDOM)
    const top = this.contentDOM.getBoundingClientRect().top + parseFloat(style.paddingTop)
    const lineHeight = parseFloat(style.lineHeight) || 22
    const line = Math.min(this.lines - 1, Math.max(0, Math.floor((event.clientY - top) / lineHeight)))
    const start = position + 1 + lineStartOffset(this.node.textContent, line)
    this.view.focus()
    this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, start)).scrollIntoView())
  }

  private async copy(): Promise<void> {
    const text = codeToCopy(this.node.textContent, this.node.attrs.closed !== false)
    const copied = await copyCodeText(text, {clipboard: navigator.clipboard, fallback: legacyCopy})
    if (this.destroyed) return
    this.copyButton.dataset.state = copied ? "copied" : "failed"
    // Clear first, so a repeated "Copied" is announced again.
    this.status.textContent = ""
    if (this.announceFrame !== undefined) cancelAnimationFrame(this.announceFrame)
    this.announceFrame = requestAnimationFrame(() => {
      this.announceFrame = undefined
      if (!this.destroyed) this.status.textContent = copied ? "Copied" : "Copy failed"
    })
    clearTimeout(this.feedbackTimer)
    this.feedbackTimer = setTimeout(() => {
      if (this.destroyed) return
      delete this.copyButton.dataset.state
      this.status.textContent = ""
    }, FEEDBACK_MS)
  }

  private render(node: ProseMirrorNode, initial: boolean): void {
    const previous = this.node
    this.node = node
    if (!initial && node === previous) return
    this.dom.dataset.info = node.attrs.info
    this.dom.dataset.closed = String(node.attrs.closed !== false)
    // A long block is not rescanned when an edit elsewhere only moves it.
    if (initial || needsRecount(previous, node)) {
      const lines = codeLineCount(node.textContent)
      if (lines !== this.lines) {
        this.lines = lines
        this.gutter.textContent = gutterText(lines)
      }
    }
    const label = infoLabel(String(node.attrs.info ?? ""))
    if (this.label.textContent !== label) this.label.textContent = label
    this.label.hidden = !label
  }
}

/**
 * Marks the code block holding the caret with `code-caret`. Touch devices
 * and the focus-based handle mode have no hover, so CSS shows the
 * label and copy button from this class there instead.
 */
export function codeCaretPlugin(): Plugin {
  return new Plugin({props: {decorations: (state) => {
    const {$head} = state.selection
    if ($head.parent.type.name !== "code_block") return DecorationSet.empty
    const start = $head.before()
    return DecorationSet.create(state.doc, [Decoration.node(start, start + $head.parent.nodeSize, {class: "code-caret"})])
  }}})
}
