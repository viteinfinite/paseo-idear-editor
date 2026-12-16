import {Plugin, PluginKey} from "prosemirror-state"
import {Decoration, DecorationSet} from "prosemirror-view"
import type {Node} from "prosemirror-model"
import {parseMarkdown} from "../editor/parse.js"
import type {MarkdownSurface} from "../editor/surface.js"
import type {HookEventV1} from "./activity.js"

export const READ_COMPLETION_TTL_MS = 8_000

export type SourceRange = {start: number; end: number}
const presenceKey = new PluginKey<DecorationSet>("agent-document-presence")
export const documentPresencePlugin = new Plugin<DecorationSet>({
  key: presenceKey,
  state: {
    init: () => DecorationSet.empty,
    apply: (transaction, previous) => transaction.docChanged ? DecorationSet.empty
      : transaction.getMeta(presenceKey) ?? previous,
  },
  props: {decorations: state => presenceKey.getState(state)},
})

/** Exact unique edits only; ambiguous or missing needles honestly indicate the file. */
export function presenceRange(event: HookEventV1, source: string, clean: boolean): SourceRange | null {
  if (event.toolName === "Edit") {
    if (!clean) return null
    const needle = event.phase === "success" ? event.editNewText : event.editOldText
    if (!needle) return null
    const start = source.indexOf(needle)
    return start >= 0 && source.indexOf(needle, start + 1) < 0 ? {start, end: start + needle.length} : null
  }
  if (event.toolName !== "Read" || !clean || (!event.readOffset && !event.readLimit)) return null
  const starts = [0]
  for (let index = 0; index < source.length; index++) if (source[index] === "\n") starts.push(index + 1)
  const line = (event.readOffset ?? 1) - 1
  if (line >= starts.length) return null
  return {start: starts[line], end: event.readLimit ? starts[line + event.readLimit] ?? source.length : source.length}
}

export function presenceDecorations(doc: Node, source: string, range: SourceRange | null, label: string, kind: "read" | "change" = "change"): DecorationSet {
  const parsed = parseMarkdown(source)
  const blocks = parsed.markdown.blocks
  const decorations: Decoration[] = []
  const exactBlocks = blocks.length === doc.childCount && parsed.doc.eq(doc)
  const requestedRange = range
  if (requestedRange && (!exactBlocks || !blocks.some(block => block.sourceRange.start < requestedRange.end && block.sourceRange.end > requestedRange.start))) {
    range = null
    label += " · whole document"
  }
  doc.forEach((node, position, index) => {
    const block = blocks[index]
    if (range && exactBlocks && block && !(block.sourceRange.start < range.end && block.sourceRange.end > range.start)) return
    decorations.push(Decoration.node(position, position + node.nodeSize, {class: kind === "read" ? "agent-presence-block agent-presence-read" : "agent-presence-block"}))
    if (decorations.length === 1) decorations.push(Decoration.widget(position, () => {
      const badge = document.createElement("span")
      badge.className = kind === "read" ? "agent-presence-label agent-presence-read-label" : "agent-presence-label"
      badge.textContent = label
      badge.setAttribute("contenteditable", "false")
      badge.setAttribute("role", "status")
      return badge
    }, {side: -1}))
  })
  return DecorationSet.create(doc, decorations)
}

type DocumentContext = {surface: MarkdownSurface; repositoryId: string; relativePath: string; clean: boolean} | null
function operationLabel(event: HookEventV1, passage: boolean): string {
  const actions: Record<string, string> = {Read: "reading", Edit: "editing", Write: "writing"}
  let outcome = actions[event.toolName]
  if (event.phase === "failure") outcome = `${event.toolName.toLowerCase()} failed`
  if (event.phase === "success") outcome = event.toolName === "Read" ? "recently read" : `${event.toolName.toLowerCase()} complete`
  return `Claude: ${outcome}${passage ? "" : " · whole document"}`
}
function renderPresence(surface: MarkdownSurface, event: HookEventV1, options: {clean: boolean; confirmedReplacement?: boolean}): void {
  // PostToolUse arrives before disk refresh. New text elsewhere in the old
  // source is no evidence that this operation touched that passage.
  const awaitingReplacement = event.toolName === "Edit" && event.phase === "success" && !options.confirmedReplacement
  const range = awaitingReplacement ? null : presenceRange(event, surface.source, options.clean)
  const decorations = presenceDecorations(surface.view.state.doc, surface.source, range, operationLabel(event, range !== null), event.toolName === "Read" ? "read" : "change")
  surface.view.dispatch(surface.view.state.tr.setMeta(presenceKey, decorations).setMeta("addToHistory", false))
}
function presenceLifetime(event: HookEventV1): number {
  if (event.phase === "pre") return 15_000
  if (event.toolName === "Read" && event.phase === "success") return READ_COMPLETION_TTL_MS
  return 3_000
}
function retainedEvent(event: HookEventV1): HookEventV1 {
  const {editOldText: _old, editNewText, ...metadata} = event
  if (event.toolName === "Edit" && event.phase === "success" && editNewText) return {...metadata, editNewText}
  return metadata
}
type VisibleOperation = {
  surface: MarkdownSurface
  event: HookEventV1
  repositoryId: string
  relativePath: string
  revision: number
  expires: number
}
/** Keeps source text only for the lifetime of one visible operation. */
export class DocumentPresence {
  private timer: ReturnType<typeof setTimeout> | undefined
  private current: VisibleOperation | undefined
  constructor(private readonly context: () => DocumentContext) {}

  apply(event: HookEventV1, repositoryId: string): void {
    const context = this.context()
    if (!context || context.repositoryId !== repositoryId || context.relativePath !== event.relativePath
      || event.pathState !== "inside" || !["Read", "Edit", "Write"].includes(event.toolName)) return
    this.clear()
    renderPresence(context.surface, event, {clean: context.clean})
    this.current = {
      surface: context.surface, event: retainedEvent(event), repositoryId, relativePath: context.relativePath,
      revision: context.surface.revision,
      expires: Date.now() + presenceLifetime(event),
    }
    this.scheduleCheck()
  }

  private scheduleCheck(): void {
    this.timer = setTimeout(() => this.reconcile(), 100)
  }

  private reconcile(): void {
    const active = this.context()
    const current = this.current
    if (!current || !active || active.surface !== current.surface || active.repositoryId !== current.repositoryId
      || active.relativePath !== current.relativePath || Date.now() >= current.expires) {
      this.clear()
      return
    }
    if (current.surface.revision !== current.revision) {
      if (!this.canReapplyAfterRefresh(current, active.clean)) {
        this.clear()
        return
      }
      renderPresence(current.surface, current.event, {clean: true, confirmedReplacement: true})
      current.revision = current.surface.revision
    }
    this.scheduleCheck()
  }

  private canReapplyAfterRefresh(operation: VisibleOperation, clean: boolean): boolean {
    const {event, surface} = operation
    return clean && event.phase === "success" && (event.toolName === "Edit" || event.toolName === "Write")
      && surface.lastDiskReplacementRevision === surface.revision
  }

  clearSession(sessionId: string): void {
    if (this.current?.event.nativeSessionId === sessionId) this.clear()
  }

  clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const current = this.current
    this.current = undefined
    if (!current || current.surface.view.isDestroyed) return
    current.surface.view.dispatch(current.surface.view.state.tr
      .setMeta(presenceKey, DecorationSet.empty).setMeta("addToHistory", false))
  }
}
