import type {EditorInteraction} from "./settings.js"
import type {CancellableDrag, DragGuard} from "./drag-guard.js"
import type {EditorView} from "prosemirror-view"
import {selectedCell} from "./table/cells.js"
import type {BlockActions, BlockTarget} from "./block-actions.js"
import {chooseLassoSegment} from "./block-lasso-selection.js"
import {blockHandleClearHeight, blockHandleHeight, blockHandleRail, blockHandleSize, dropBoundaries, edgeScrollSpeed, measureDropRows, selectDropIntent,
  type BlockMeasurement, type DropBoundary, type DropIntent} from "./block-drag-geometry.js"

interface MeasuredTarget extends BlockMeasurement {
  target: BlockTarget
  dom: HTMLElement
  right: number
  firstLine: number
  firstLineContent: number
  gripLeft: number
  gripRight: number
  sweepLeft: number
  sweepRight: number
  sweepTop: number
  sweepBottom: number
  sweepTopContent: number
  sweepBottomContent: number
}
interface Drag {
  source: MeasuredTarget
  sources: readonly BlockTarget[]
  handle: HTMLButtonElement
  targets: readonly BlockTarget[]
  boundaries: DropBoundary[]
  pointerId: number
  x: number
  y: number
  lastFrame: number
  intent: DropIntent | null
}
interface PendingPress {
  source: MeasuredTarget
  handle: HTMLButtonElement
  pointerId: number
  x: number
  y: number
  targets: readonly BlockTarget[]
}
interface Lasso {
  pointerId: number
  startX: number
  startY: number
  startContentY: number
  x: number
  y: number
  lastFrame: number
  active: boolean
  parentId: string | null
}
interface Rect {left: number; top: number; right: number; bottom: number}

/** Geometry and pointer lifetime only. Every structural edit goes through BlockActions. */
export class BlockDragController {
  private readonly overlay = document.createElement("div")
  private readonly handle = document.createElement("button")
  private readonly marker = document.createElement("div")
  private readonly ghost = document.createElement("div")
  private readonly selectionRectangle = document.createElement("div")
  private readonly listeners = new AbortController()
  private active = true
  private owner: MeasuredTarget | null = null
  private drag: Drag | null = null
  private pending: PendingPress | null = null
  private lasso: Lasso | null = null
  private frameId = 0
  private lassoFrameId = 0
  private windowFocused = true
  private selectedIds = new Set<string>()
  private readonly resizeObserver: ResizeObserver
  private refreshFrame = 0
  private hover: {x: number; y: number} | null = null
  /** Escape (via the shared guard) cancels this drag only while it is the active one. */
  private readonly dragOwner: CancellableDrag = {cancel: () => this.cancel()}
  private readonly lassoOwner: CancellableDrag = {cancel: () => this.finishLasso(true)}

  constructor(private readonly view: EditorView, private readonly blocks: BlockActions,
    private readonly scroller: HTMLElement,
    private readonly showSelection: (targets: readonly BlockTarget[]) => void,
    private readonly showSource: (targets: readonly BlockTarget[]) => void,
    private interaction: EditorInteraction,
    private readonly guard: DragGuard) {
    this.overlay.className = "block-drag-overlay"
    this.handle.className = "block-drag-handle"
    this.handle.type = "button"
    this.handle.title = "Drag the left gutter to select blocks; drag this handle to move"
    this.handle.setAttribute("aria-label", "Select or move block")
    this.handle.setAttribute("aria-keyshortcuts", "Enter")
    this.view.dom.setAttribute("aria-keyshortcuts", "Alt+Shift+M")
    this.handle.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${[6, 12, 18].flatMap(y =>
      [9, 15].map(x => `<circle cx="${x}" cy="${y}" r="1.5"/>`)).join("")}</svg>`
    this.marker.className = "block-drag-marker"
    this.marker.setAttribute("aria-hidden", "true")
    this.ghost.className = "block-drag-ghost"
    this.ghost.setAttribute("aria-hidden", "true")
    this.selectionRectangle.className = "block-selection-lasso"
    this.selectionRectangle.setAttribute("aria-hidden", "true")
    this.handle.hidden = this.marker.hidden = this.ghost.hidden = this.selectionRectangle.hidden = true
    this.overlay.append(this.selectionRectangle, this.handle, this.marker, this.ghost)
    document.body.append(this.overlay)
    const options = {signal: this.listeners.signal}
    this.handle.addEventListener("pointerdown", this.start, options)
    this.handle.addEventListener("click", this.keyboardActivate, options)
    window.addEventListener("pointermove", this.pointerMove, options)
    window.addEventListener("pointerup", this.pointerUp, options)
    window.addEventListener("pointercancel", this.cancel, options)
    window.addEventListener("blur", this.blur, options)
    window.addEventListener("focus", () => { this.windowFocused = true; this.refresh() }, options)
    document.addEventListener("focusin", this.focusChanged, options)
    document.addEventListener("focusout", this.focusChanged, options)
    window.addEventListener("resize", this.layoutChanged, options)
    this.handle.addEventListener("lostpointercapture", this.cancel, options)
    scroller.addEventListener("scroll", this.scroll, options)
    scroller.addEventListener("pointerdown", this.startLasso, {...options, capture: true})
    scroller.addEventListener("lostpointercapture", this.lostLassoCapture, options)
    window.addEventListener("scroll", this.layoutChanged, options)
    document.addEventListener("pointerleave", this.leave, options)
    window.visualViewport?.addEventListener("resize", this.layoutChanged, options)
    window.visualViewport?.addEventListener("scroll", this.layoutChanged, options)
    view.dom.addEventListener("pointerdown", this.clearSelectionFromEditor, options)
    window.addEventListener("keydown", this.keydown, {...options, capture: true})
    this.resizeObserver = new ResizeObserver(this.refresh)
    this.resizeObserver.observe(view.dom)
    this.resizeObserver.observe(scroller)
    this.setInteraction(interaction)
  }

  setActive(active: boolean): void {
    this.active = active
    if (!active) {
      this.invalidate()
      cancelAnimationFrame(this.refreshFrame)
      this.refreshFrame = 0
      this.overlay.hidden = true
    } else {
      this.overlay.hidden = false
      this.refresh()
    }
  }

  private enabled(): boolean {
    return this.active && this.view.editable && this.view.dom.isConnected
  }

  setInteraction(interaction: EditorInteraction): void {
    this.invalidate()
    this.interaction = interaction
    this.overlay.dataset.blockHandles = interaction.blockHandles
    this.refresh()
  }

  syncSelection(targets: readonly BlockTarget[]): void {
    this.updateSelection(targets)
  }

  /** Batch document and layout updates; idle editors never run a continuous loop. */
  refresh = (): void => {
    if (!this.enabled()) return
    if (this.refreshFrame) return
    this.refreshFrame = requestAnimationFrame(() => {
      this.refreshFrame = 0
      if (!this.enabled()) return
      if (this.drag) this.updateTarget()
      else if (this.interaction.blockHandles === "on-focus") this.renderFocused()
      else if (this.hover) this.updateHover(this.hover.x, this.hover.y)
    })
  }

  /** Only the focused block owns a mobile grip; browser width never selects this mode. */
  private renderFocused(): void {
    if (!this.windowFocused || !this.hasEditorFocus()) {
      this.reveal(null)
      return
    }
    const active = document.activeElement
    const measured = this.measure(this.blocks.targets())
    const focusedNode = active && active !== this.view.dom && this.view.dom.contains(active)
      ? measured.filter(owner => owner.target.kind !== "list" && owner.dom.contains(active)).at(-1)
      : null
    if (selectedCell(this.view.state) && (!focusedNode || active?.closest(".tableWrapper"))) {
      // Cell editing owns its pills. An unrelated node view may intentionally
      // retain the old PM selection, so its actual focused block takes priority.
      this.reveal(null)
      return
    }
    const selected = this.blocks.selected()
    const owner = focusedNode ?? measured.find(owner => owner.target.id === selected?.id)
    this.reveal(owner?.target.actionable ? owner : null)
  }

  private hasEditorFocus(): boolean {
    const active = document.activeElement
    return !!active && (this.view.dom.contains(active) || this.overlay.contains(active)
      || [...this.scroller.querySelectorAll(".table-handles")].some(overlay => overlay.contains(active)))
  }

  /** Called synchronously before document replacement so stale IDs never survive an edit. */
  invalidate(): void {
    this.finish(true)
    this.finishLasso(true)
    this.blocks.clearSelection()
    this.updateSelection([])
    this.reveal(null)
    this.hover = null
  }

  destroy(): void {
    this.invalidate()
    cancelAnimationFrame(this.refreshFrame)
    this.resizeObserver.disconnect()
    this.listeners.abort()
    this.overlay.remove()
  }

  private bounds() {
    const rect = this.scroller.getBoundingClientRect()
    const viewport = window.visualViewport
    const left = Math.max(rect.left, viewport?.offsetLeft ?? 0)
    const top = Math.max(rect.top, viewport?.offsetTop ?? 0)
    const right = Math.min(rect.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth))
    const bottom = Math.min(rect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight))
    Object.assign(this.overlay.style, {left: `${left}px`, top: `${top}px`,
      width: `${Math.max(0, right - left)}px`, height: `${Math.max(0, bottom - top)}px`})
    return {left, top, right, bottom}
  }

  private inside(x: number, y: number): boolean {
    const bounds = this.bounds()
    return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom
  }

  private measure(targets: readonly BlockTarget[]): MeasuredTarget[] {
    const scrollerRect = this.scroller.getBoundingClientRect()
    const contentOffsetY = this.scroller.scrollTop - scrollerRect.top
    const editorRect = this.view.dom.getBoundingClientRect()
    const contentLeft = editorRect.left + parseFloat(getComputedStyle(this.view.dom).paddingLeft)
    const byId = new Map(targets.map(target => [target.id, target]))
    return targets.flatMap(target => {
      const node = this.view.nodeDOM(target.position)
      if (!(node instanceof HTMLElement)) return []
      const rect = node.getBoundingClientRect()
      // A container starts before its first child, not on that child's text.
      // Follow leading model children to anchor quotes, items and tables at
      // their actual first line without node-view-specific padding offsets.
      let leading = this.view.state.doc.nodeAt(target.position)
      let textPosition = target.position
      while (leading && !leading.isTextblock && !leading.isLeaf && leading.firstChild) {
        leading = leading.firstChild
        textPosition++
      }
      if (leading?.isTextblock) textPosition++
      const position = Math.min(target.end - 1, textPosition)
      // Interactive node views own their internals; the document grip belongs at their outer gutter.
      const coords = node.matches("[data-editor-interactive]")
        ? {left: rect.left, top: rect.top, bottom: rect.top + 28}
        : this.view.coordsAtPos(position)
      // A parent item adds one structural level; a root list itself does not.
      // Peers share a rail even when their code, markers or checkboxes add padding.
      let depth = 0
      for (let parent = byId.get(target.parentId); parent; parent = byId.get(parent.parentId)) {
        if (parent.kind === "item") depth++
      }
      const gripRight = blockHandleRail(contentLeft, depth)
      const gripLeft = gripRight - blockHandleSize(this.interaction.blockHandles === "on-focus")
      // A list item's outer box includes its nested sublists. Lasso against the
      // first direct child block so sweeping a child does not also select its parent.
      const itemContent = target.kind === "item" ? node.querySelector<HTMLElement>(":scope > div") : null
      const itemBlock = itemContent?.firstElementChild instanceof HTMLElement
        && !itemContent.firstElementChild.matches("ul.rich-list, ol.rich-list")
        ? itemContent.firstElementChild : null
      const sweepRect = itemBlock?.getBoundingClientRect() ?? rect
      const firstLine = coords.top + Math.min(28, coords.bottom - coords.top) / 2
      return [{target, dom: node, top: rect.top, bottom: structuralBottom(node), gripLeft, gripRight,
        left: coords.left, right: rect.right, firstLine, firstLineContent: firstLine + contentOffsetY,
        sweepLeft: sweepRect.left, sweepRight: sweepRect.right, sweepTop: sweepRect.top, sweepBottom: sweepRect.bottom,
        sweepTopContent: sweepRect.top + contentOffsetY, sweepBottomContent: sweepRect.bottom + contentOffsetY}]
    })
  }

  private startLasso = (event: PointerEvent): void => {
    if (!this.enabled() || event.button !== 0 || event.isPrimary === false || event.pointerType === "touch"
      || this.guard.active || this.drag || this.pending || this.lasso) return
    if (event.target instanceof Element && event.target.closest(
      ".block-drag-handle, .table-handles, [data-editor-interactive], .task-checkbox-target, button, input, select, textarea, a")) return
    const bounds = this.bounds()
    const {clientX: x, clientY: y} = event
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return
    const editorRect = this.view.dom.getBoundingClientRect()
    const editorStyle = getComputedStyle(this.view.dom)
    const textLeft = editorRect.left + parseFloat(editorStyle.paddingLeft)
    const textRight = editorRect.right - parseFloat(editorStyle.paddingRight)
    const outsideText = x < textLeft || x > textRight
    if (!outsideText || !this.guard.claim(this.lassoOwner)) return
    event.preventDefault()
    event.stopPropagation()
    this.hover = null
    this.reveal(null)
    this.lasso = {pointerId: event.pointerId, startX: x, startY: y, startContentY: this.contentY(y), x, y,
      lastFrame: performance.now(), active: false, parentId: null}
    try {
      this.scroller.setPointerCapture(event.pointerId)
    } catch {
      this.finishLasso(true)
    }
  }

  private lassoContentRectangle(lasso: Lasso, bounds: {left: number; right: number}): Rect {
    // X stays in client coordinates; Y is relative to the scroller's content.
    const left = Math.max(bounds.left, Math.min(lasso.startX, lasso.x))
    const right = Math.min(bounds.right, Math.max(lasso.startX, lasso.x))
    const currentContentY = this.contentY(lasso.y)
    const top = Math.min(lasso.startContentY, currentContentY)
    const bottom = Math.max(lasso.startContentY, currentContentY)
    return {left, top, right: Math.max(left, right), bottom}
  }

  private lassoViewportRectangle(rect: Rect, bounds: Rect): Rect {
    const top = Math.max(bounds.top, Math.min(bounds.bottom, this.clientY(rect.top)))
    const bottom = Math.max(top, Math.max(bounds.top, Math.min(bounds.bottom, this.clientY(rect.bottom))))
    return {left: rect.left, top, right: rect.right, bottom}
  }

  private contentY(clientY: number): number {
    return clientY - this.scroller.getBoundingClientRect().top + this.scroller.scrollTop
  }

  private clientY(contentY: number): number {
    return this.scroller.getBoundingClientRect().top + contentY - this.scroller.scrollTop
  }

  private updateLasso(): void {
    const lasso = this.lasso
    if (!lasso) return
    const distance = Math.hypot(lasso.x - lasso.startX, lasso.y - lasso.startY)
    if (!lasso.active) {
      if (distance < 5) return
      lasso.active = true
      this.blocks.clearSelection()
      this.updateSelection([])
      this.overlay.classList.add("is-lassoing")
    }
    const bounds = this.bounds()
    const contentRect = this.lassoContentRectangle(lasso, bounds)
    const visibleRect = this.lassoViewportRectangle(contentRect, bounds)
    this.selectionRectangle.hidden = false
    Object.assign(this.selectionRectangle.style, {left: `${visibleRect.left - bounds.left}px`, top: `${visibleRect.top - bounds.top}px`,
      width: `${visibleRect.right - visibleRect.left}px`, height: `${visibleRect.bottom - visibleRect.top}px`})

    const hits = this.measure(this.blocks.targets()).filter(owner => owner.target.actionable && owner.target.selectable
      && intersects(contentRect, {left: owner.sweepLeft, top: owner.sweepTopContent,
        right: owner.sweepRight, bottom: owner.sweepBottomContent}))
    if (!hits.length) {
      lasso.parentId = null
      this.blocks.clearSelection()
      this.updateSelection([])
      return
    }
    // One lasso gesture chooses one sibling list. Keep it stable while sweeping
    // nested lists so a parent item never gets moved together with descendants twice.
    if (!lasso.parentId) {
      const startTarget = hits.reduce((closest, target) =>
        Math.abs(target.firstLineContent - lasso.startContentY) < Math.abs(closest.firstLineContent - lasso.startContentY)
          ? target : closest)
      lasso.parentId = startTarget.target.parentId
    }
    const group = hits.filter(owner => owner.target.parentId === lasso.parentId)
    if (!group.length) {
      this.blocks.clearSelection()
      this.updateSelection([])
      return
    }
    const siblings = this.measure(this.blocks.targets()).filter(owner => owner.target.parentId === lasso.parentId)
    const chosen = chooseLassoSegment(siblings, new Set(group.map(owner => owner.target.id)), lasso.startContentY)
    const first = chosen[0]?.target
    const last = chosen.at(-1)?.target
    if (first && last && this.blocks.select(first.id)) {
      if (first.id !== last.id) this.blocks.extendSelection(last.id)
      this.updateSelection(this.blocks.selectedTargets())
    }
  }

  private lassoFrame = (now: number): void => {
    const lasso = this.lasso
    if (!lasso) return
    if (this.inside(lasso.x, lasso.y)) {
      const bounds = this.bounds()
      const elapsed = Math.min(40, Math.max(0, now - lasso.lastFrame))
      this.scroller.scrollTop += edgeScrollSpeed(lasso.y, bounds.top, bounds.bottom) * elapsed / 1000
    }
    lasso.lastFrame = now
    this.updateLasso()
    this.lassoFrameId = requestAnimationFrame(this.lassoFrame)
  }

  private finishLasso(cancelled: boolean): void {
    const lasso = this.lasso
    if (!lasso) return
    this.lasso = null
    cancelAnimationFrame(this.lassoFrameId)
    this.lassoFrameId = 0
    this.guard.release(this.lassoOwner)
    this.overlay.classList.remove("is-lassoing")
    this.selectionRectangle.hidden = true
    if (this.scroller.hasPointerCapture(lasso.pointerId)) this.scroller.releasePointerCapture(lasso.pointerId)
    if (cancelled && lasso.active) {
      this.blocks.clearSelection()
      this.updateSelection([])
    } else if (cancelled) {
      this.updateSelection(this.blocks.selectedTargets())
    } else if (lasso.active && this.blocks.selectedTargets().length) {
      // The gutter pointerdown is prevented so it cannot select text. Restore
      // editor focus after the gesture so keyboard editing keeps a visible caret.
      this.view.focus()
    }
    this.refresh()
  }

  private lostLassoCapture = (event: PointerEvent): void => {
    if (this.lasso?.pointerId === event.pointerId) this.finishLasso(true)
  }

  private startLassoDrag(): void {
    if (this.lasso?.active) this.lassoFrameId = requestAnimationFrame(this.lassoFrame)
  }

  private reveal(owner: MeasuredTarget | null): void {
    this.owner = owner
    this.handle.hidden = !owner
    if (owner) this.positionHandle(this.drag?.handle ?? this.handle, owner)
  }

  private positionHandle(button: HTMLButtonElement, owner: MeasuredTarget, bounds = this.bounds()): void {
    const left = Math.max(bounds.left, owner.gripLeft)
    const width = Math.max(0, Math.min(blockHandleSize(this.interaction.blockHandles === "on-focus"), owner.gripRight - left))
    const controls = [...this.view.dom.querySelectorAll(".task-checkbox-target")].map(control => control.getBoundingClientRect())
    const height = blockHandleClearHeight(owner.firstLine, blockHandleHeight(this.interaction.blockHandles === "on-focus"), left, left + width, controls)
    const top = owner.firstLine - height / 2
    // A nearby parent checkbox can shorten the target symmetrically; the glyph
    // stays centered on the first line and never steals that checkbox's taps.
    button.hidden = width < 8 || height < 16 || top + height <= bounds.top || top >= bounds.bottom
    button.setAttribute("aria-label", owner.target.kind === "item"
      ? "Select or move list item and children" : "Select or move block")
    button.dataset.blockId = owner.target.id
    button.setAttribute("aria-pressed", String(this.selectedIds.has(owner.target.id)))
    Object.assign(button.style, {left: `${left - bounds.left}px`, top: `${top - bounds.top}px`, width: `${width}px`, height: `${height}px`})
  }

  private updateHover(x: number, y: number): void {
    // A table row or column drag is active: no block grip appears meanwhile.
    if (!this.enabled()) { this.reveal(null); return }
    if (!this.inside(x, y) || this.guard.active) { this.reveal(null); return }
    // Keep the single grip reachable even if a neighbouring block's gutter overlaps it.
    const grip = this.handle.getBoundingClientRect()
    if (!this.handle.hidden && x >= grip.left && x <= grip.right && y >= grip.top && y <= grip.bottom) return
    const bounds = this.bounds()
    const candidates = this.measure(this.blocks.targets()).filter(({target, dom, left, gripLeft, right, top, bottom}) =>
      (!dom.matches("[data-editor-interactive]") || x < left)
      && target.actionable && target.kind !== "list" && y >= top && y <= bottom
      && x >= Math.max(bounds.left, gripLeft) && x <= right)
    this.reveal(candidates.at(-1) ?? null)
  }

  private start = (event: PointerEvent): void => {
    if (!this.enabled() || event.button !== 0 || this.drag || this.pending) return
    const handle = event.currentTarget as HTMLButtonElement
    const owner = this.measure(this.blocks.targets()).find(candidate => candidate.target.id === handle.dataset.blockId)
      ?? (this.interaction.blockHandles === "on-focus" ? this.owner : null)
    if (!owner) return
    event.preventDefault()
    const targets = this.blocks.targets()
    if (!targets.some(target => target.id === owner.target.id)) { this.invalidate(); return }
    const selected = this.blocks.selectedTargets()
    if (!selected.some(target => target.id === owner.target.id) && !this.blocks.select(owner.target.id)) return
    const sources = this.blocks.selectedTargets()
    if (!sources.some(target => target.id === owner.target.id)) { this.updateSelection(selected); return }
    this.updateSelection(sources)
    this.pending = {source: owner, handle, pointerId: event.pointerId, x: event.clientX, y: event.clientY, targets}
    handle.setPointerCapture(event.pointerId)
  }

  private keyboardActivate = (event: MouseEvent): void => {
    // Pointer selection is handled on pointerdown so it can turn into a drag
    // without a second click event changing the selected range.
    if (event.detail !== 0 || !this.enabled()) return
    const handle = event.currentTarget as HTMLButtonElement
    const id = handle.dataset.blockId
    if (!id) return
    this.blocks.select(id)
    this.updateSelection(this.blocks.selectedTargets())
  }

  private beginDrag(pending: PendingPress): void {
    if (!this.guard.claim(this.dragOwner)) { this.pending = null; return }
    const sources = this.blocks.selectedTargets()
    if (!sources.some(target => target.id === pending.source.target.id)) {
      this.guard.release(this.dragOwner)
      this.pending = null
      this.updateSelection([])
      return
    }
    this.pending = null
    const ids = sources.map(target => target.id)
    this.drag = {source: pending.source, sources, handle: pending.handle, targets: pending.targets,
      boundaries: dropBoundaries(pending.targets, ids,
        (group, destination) => this.blocks.canMoveGroup(group, destination)),
      pointerId: pending.pointerId, x: pending.x, y: pending.y, lastFrame: performance.now(), intent: null}
    this.showSource(sources)
    this.ghost.textContent = sources.length > 1 ? `Move ${sources.length} blocks` : pending.source.dom.textContent?.slice(0, 115) ?? "Move block"
    this.ghost.hidden = false
    this.overlay.classList.add("is-dragging")
    this.updateTarget()
    this.frameId = requestAnimationFrame(this.frame)
  }

  private pointerMove = (event: PointerEvent): void => {
    if (this.lasso?.pointerId === event.pointerId) {
      this.lasso.x = event.clientX
      this.lasso.y = event.clientY
      this.updateLasso()
      if (this.lasso?.active && !this.lassoFrameId) this.startLassoDrag()
      return
    }
    if (!this.enabled()) {
      if (this.owner || this.drag) this.invalidate()
      this.overlay.hidden = true
      return
    }
    this.overlay.hidden = false
    if (event.target instanceof Element && event.target.closest("[data-editor-interactive]")) {
      this.hover = null
      this.reveal(null)
      return
    }
    this.hover = {x: event.clientX, y: event.clientY}
    if (this.pending?.pointerId === event.pointerId && !this.drag) {
      const pending = this.pending
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) >= 5) this.beginDrag(pending)
      else return
    }
    if (!this.drag) {
      if (this.interaction.blockHandles === "on-hover") this.updateHover(event.clientX, event.clientY)
      return
    }
    if (event.pointerId !== this.drag.pointerId) return
    this.drag.x = event.clientX
    this.drag.y = event.clientY
    this.updateTarget()
  }

  private pointerUp = (event: PointerEvent): void => {
    if (this.lasso?.pointerId === event.pointerId) {
      this.lasso.x = event.clientX
      this.lasso.y = event.clientY
      this.updateLasso()
      this.finishLasso(false)
      return
    }
    const pending = this.pending
    if (pending && event.pointerId === pending.pointerId && !this.drag) {
      this.pending = null
      if (pending.handle.hasPointerCapture(pending.pointerId)) pending.handle.releasePointerCapture(pending.pointerId)
      this.updateSelection(this.blocks.selectedTargets())
      this.refresh()
      return
    }
    if (!this.drag || event.pointerId !== this.drag.pointerId) return
    this.drag.x = event.clientX
    this.drag.y = event.clientY
    this.updateTarget()
    this.finish(false)
  }

  private updateTarget(): void {
    const drag = this.drag
    if (!drag) return
    const bounds = this.bounds()
    const inside = this.inside(drag.x, drag.y)
    const editorRect = this.view.dom.getBoundingClientRect()
    const editorStyle = getComputedStyle(this.view.dom)
    const left = editorRect.left + parseFloat(editorStyle.paddingLeft)
    const measured = this.measure(drag.targets)
    const rows = measureDropRows(drag.boundaries, new Map(measured.map(target => [target.target.id, target])), left)
    drag.intent = inside ? selectDropIntent(rows, drag.x, drag.y) : null
    this.marker.hidden = !drag.intent?.destination
    this.ghost.hidden = !inside
    const owner = measured.find(target => target.target.id === drag.source.target.id)
    if (owner) this.reveal(owner)
    if (drag.intent) Object.assign(this.marker.style, {left: `${drag.intent.left - bounds.left}px`,
      top: `${drag.intent.y - bounds.top}px`, width: `${Math.max(0, Math.min(bounds.right,
        editorRect.right - parseFloat(editorStyle.paddingRight)) - drag.intent.left)}px`})
    Object.assign(this.ghost.style, {left: `${Math.max(0, Math.min(drag.x + 14 - bounds.left, bounds.right - bounds.left - 280))}px`,
      top: `${Math.max(0, Math.min(drag.y + 14 - bounds.top, bounds.bottom - bounds.top - this.ghost.offsetHeight))}px`})
  }

  private frame = (now: number): void => {
    const drag = this.drag
    if (!drag) return
    if (this.inside(drag.x, drag.y)) {
      const bounds = this.bounds()
      const elapsed = Math.min(40, Math.max(0, now - drag.lastFrame))
      this.scroller.scrollTop += edgeScrollSpeed(drag.y, bounds.top, bounds.bottom) * elapsed / 1000
    }
    drag.lastFrame = now
    this.updateTarget()
    this.frameId = requestAnimationFrame(this.frame)
  }

  private finish(cancelled: boolean): void {
    const drag = this.drag
    const pending = this.pending
    if (!drag && !pending) return
    this.pending = null
    if (pending && pending.handle.hasPointerCapture(pending.pointerId)) pending.handle.releasePointerCapture(pending.pointerId)
    if (!drag) {
      this.updateSelection(this.blocks.selectedTargets())
      this.refresh()
      return
    }
    this.drag = null
    this.guard.release(this.dragOwner)
    cancelAnimationFrame(this.frameId)
    this.showSource([])
    this.marker.hidden = this.ghost.hidden = true
    this.overlay.classList.remove("is-dragging")
    if (drag.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId)
    this.reveal(null)
    if (!cancelled && drag.intent?.destination) this.blocks.moveGroup(drag.sources.map(target => target.id), drag.intent.destination)
    this.updateSelection(this.blocks.selectedTargets())
    this.refresh()
  }

  private clearSelectionFromEditor = (): void => {
    if (this.drag || this.pending) return
    this.blocks.clearSelection()
    this.updateSelection([])
  }

  private keydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      this.escape()
      return
    }
    if ((event.key === "Backspace" || event.key === "Delete")
      && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing
      && !this.isInputTarget(event.target)) {
      const selected = this.blocks.selectedTargets()
      if (selected.length) {
        // A lasso range is separate from ProseMirror's text selection. Handle
        // it before WebKit's Backspace navigation and before editor keymaps.
        event.preventDefault()
        event.stopImmediatePropagation()
        if (this.blocks.deleteGroup(selected.map(target => target.id))) {
          this.updateSelection(this.blocks.selectedTargets())
        }
        return
      }
    }
    if (event.altKey && event.shiftKey && event.code === "KeyM"
      && event.target instanceof Node && this.view.dom.contains(event.target)) {
      const selected = this.blocks.selectedTargets()[0] ?? this.blocks.selected()
      if (selected?.actionable && this.focusTarget(selected)) {
        event.preventDefault()
        return
      }
    }
    if (event.target instanceof Node && this.view.dom.contains(event.target)
      && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      this.blocks.clearSelection()
      this.updateSelection([])
    }
  }

  private isInputTarget(target: EventTarget | null): boolean {
    const elements = [target instanceof Element ? target : null, document.activeElement]
    return elements.some(element => {
      if (!(element instanceof Element)) return false
      if (element.closest("input, textarea, select")) return true
      const editable = element.closest('[contenteditable]:not([contenteditable="false"]), [role="textbox"]')
      return Boolean(editable && !this.view.dom.contains(editable))
    })
  }

  private updateSelection(targets: readonly BlockTarget[]): void {
    this.selectedIds = new Set(targets.map(target => target.id))
    this.handle.setAttribute("aria-pressed", String(this.owner !== null && this.selectedIds.has(this.owner.target.id)))
    this.showSelection(targets)
  }

  private focusTarget(target: BlockTarget): boolean {
    const owner = this.measure(this.blocks.targets()).find(owner => owner.target.id === target.id)
    if (!owner) return false
    this.reveal(owner)
    const button = this.handle
    if (button.hidden) return false
    button.focus()
    return true
  }

  escape(): void {
    this.cancel()
    this.blocks.clearSelection()
    this.updateSelection([])
  }

  private blur = (): void => {
    this.windowFocused = false
    this.cancel()
    if (this.interaction.blockHandles === "on-focus") this.reveal(null)
  }
  private focusChanged = (): void => { this.refresh() }
  private cancel = (): void => { this.finish(true); this.finishLasso(true); this.reveal(null); this.refresh() }
  private layoutChanged = (): void => { this.cancel(); this.refresh() }
  private leave = (): void => { this.hover = null; this.cancel() }
  private scroll = (): void => {
    if (!this.enabled()) return
    if (this.lasso) this.updateLasso()
    else if (this.drag) this.updateTarget()
    else if (this.interaction.blockHandles === "on-focus") this.refresh()
    else if (this.hover) { this.reveal(null); this.updateHover(this.hover.x, this.hover.y) }
  }
}

/** Share a final child's row only when its list actually ends the item.
 * Continuation paragraphs/code after a nested list keep a separate parent-after row. */
function structuralBottom(node: HTMLElement): number {
  if (node.matches("ul.rich-list, ol.rich-list") && node.lastElementChild instanceof HTMLElement)
    return structuralBottom(node.lastElementChild)
  if (node.matches("li.rich-item")) {
    const last = node.querySelector(":scope > div")?.lastElementChild
    if (last instanceof HTMLElement && last.matches("ul.rich-list, ol.rich-list")) return structuralBottom(last)
  }
  return node.getBoundingClientRect().bottom
}

function intersects(a: Rect, b: Rect): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top
}
