import {NativeActionMenu} from "../../workspace/sidebar-native-menu.js"
import type {Command, Transaction} from "prosemirror-state"
import type {EditorView} from "prosemirror-view"
import {BLOCK_HANDLE_GAP, blockHandleIconInset, blockHandleSize, edgeScrollSpeed} from "../block-drag-geometry.js"
import type {CancellableDrag, DragGuard} from "../drag-guard.js"
import type {Align} from "../schema.js"
import type {EditorInteraction} from "../settings.js"
import {cellAtResolved, selectedCell, tableAt, type TableAt} from "./cells.js"
import {dropIndex, nearestBoundary, rowDropIndex, spanAt} from "./drag-geometry.js"
import {CELL_INSET, gripRight, rowBarTop, straddle} from "./handle-geometry.js"
import {alignIcon, gripIcon, plusIcon, trashIcon} from "./icons.js"
import {addColumnAt, addRowAt, deleteColumnAt, deleteRowAt, moveColumnAt, moveRowAt, setColumnAlign} from "./structure.js"
import {isFrontmatter} from "../frontmatter/source.js"

type Axis = "row" | "col"
interface Target {tablePos: number; row: number; col: number}
interface Box {left: number; right: number; top: number; bottom: number}
interface Drag extends Target {
  axis: Axis
  pointerId: number
  grip: HTMLButtonElement
  drop: number | null
  x: number
  y: number
  originX: number
  originY: number
  lastFrame: number
}
interface MenuAction {axis: Axis; label: string; command: (t: Target) => Command}
/** A rendered table: the node view's scrolling wrapper, the table, and the part of it in view. */
interface TableDOM {wrapper: HTMLElement; table: HTMLTableElement; rect: DOMRect; visible: Box}

/** Pointer strip left of the table (the gutter) where the row handle follows the pointer. */
const LEFT_STRIP = 72
const HIDE_DELAY = 250
/** A pill press that moves less than this is a tap: it opens the pill's menu. */
const TAP_SLOP = 6
const ALIGNMENTS: readonly {align: Align; label: string}[] = [
  {align: "left", label: "Align left"},
  {align: "center", label: "Align center"},
  {align: "right", label: "Align right"},
  {align: null, label: "No alignment"},
]

/**
 * The row handle straddles the table's left border at the active row, the
 * column handle its top border at the active column, in an overlay inside the
 * editor's scroll container. The table reserves no space for them, and the
 * gutter stays free for the table's block handle. On hover interaction they are
 * bars that follow the pointer (and fall back to the focused cell); with
 * persistent handles they are two pills for the focused cell, whose other
 * actions live in a menu. Every edit goes through the position-addressed
 * commands in structure.ts.
 */
export class TableHandles {
  private readonly overlay = element("div", "table-handles")
  private readonly bars: Record<Axis, HTMLElement> = {
    row: element("div", "table-handle-bar row-bar"), col: element("div", "table-handle-bar col-bar")}
  private readonly lines: Record<Axis, HTMLElement> = {
    row: element("div", "table-handle-line row-line"), col: element("div", "table-handle-line col-line")}
  private readonly indicator = element("div", "table-drop-indicator")
  private readonly shade = element("div", "table-drag-shade")
  private readonly menu = element("div", "table-column-menu")
  private readonly buttons = {
    rowDelete: button("danger", trashIcon, "Delete row"),
    rowGrip: button("grip", gripIcon("row"), "Drag to move row"),
    rowAdd: button("", plusIcon, "Add row below"),
    colGrip: button("grip", gripIcon("col"), "Drag to move column"),
    colAlign: button("", alignIcon(null), "Column alignment"),
    colDelete: button("danger", trashIcon, "Delete column"),
    colAdd: button("", plusIcon, "Add column right"),
  }
  private readonly menuItems = ALIGNMENTS.map(({align, label}) => {
    const item = element("button", "table-column-menu-item") as HTMLButtonElement
    item.type = "button"
    item.setAttribute("role", "menuitemradio")
    item.innerHTML = `${alignIcon(align)}<span>${label}</span>`
    item.dataset.align = align ?? "none"
    return {align, item}
  })
  /** Pills (persistent handles) put the bar's other buttons in their menu. */
  private readonly menuSeparator = element("div", "table-menu-separator")
  private readonly menuActions = ([
    {axis: "row", label: "Add row below", command: (t) => addRowAt(t.tablePos, t.row + 1, t.col)},
    {axis: "row", label: "Delete row", command: (t) => deleteRowAt(t.tablePos, t.row)},
    {axis: "col", label: "Add column right", command: (t) => addColumnAt(t.tablePos, t.col + 1)},
    {axis: "col", label: "Delete column", command: (t) => deleteColumnAt(t.tablePos, t.col)},
  ] satisfies readonly MenuAction[]).map((action) => {
    const item = element("button", "table-column-menu-item") as HTMLButtonElement
    item.type = "button"
    item.setAttribute("role", "menuitem")
    item.innerHTML = `${action.label.startsWith("Add") ? plusIcon : trashIcon}<span>${action.label}</span>`
    return {...action, item}
  })
  private readonly nativeActionMenu = new NativeActionMenu()
  private menuAxis: Axis = "col"
  /** The last pill press moved: its click is the end of a drag, not a tap. */
  private pressMoved = false
  private readonly listeners = new AbortController()
  private readonly resize = new ResizeObserver(() => this.schedule())
  private readonly dragOwner: CancellableDrag = {cancel: () => this.endDrag(false)}
  private active = true
  private windowFocused = true
  private hover: Target | null = null
  /** The alignment the column button's icon shows; undefined until first rendered. */
  private shownAlign: Align | undefined = undefined
  private menuTarget: Target | null = null
  private drag: Drag | null = null
  private hideTimer = 0
  private frameId = 0
  private renderFrame = 0

  constructor(private readonly view: EditorView, private readonly frame: HTMLElement,
    private readonly guard: DragGuard, private interaction: EditorInteraction) {
    const b = this.buttons
    this.bars.row.append(b.rowDelete, b.rowGrip, b.rowAdd)
    this.bars.col.append(b.colGrip, b.colAlign, b.colDelete, b.colAdd)
    b.colAlign.setAttribute("aria-haspopup", "menu")
    b.colAlign.setAttribute("aria-expanded", "false")
    this.menu.setAttribute("role", "menu")
    this.menu.setAttribute("aria-label", "Column alignment")
    this.menu.append(...this.menuItems.map(({item}) => item), this.menuSeparator, ...this.menuActions.map(({item}) => item))
    this.menuSeparator.setAttribute("role", "separator")
    this.menuSeparator.hidden = true
    for (const {item} of this.menuActions) item.hidden = true
    this.menu.hidden = true
    for (const node of [this.indicator, this.shade, this.lines.row, this.lines.col]) node.setAttribute("aria-hidden", "true")
    this.indicator.hidden = this.shade.hidden = true
    this.overlay.append(this.lines.row, this.lines.col, this.shade, this.indicator, this.bars.row, this.bars.col, this.menu)
    frame.append(this.overlay)
    const signal = this.listeners.signal
    // Keep editor focus and selection when a handle is pressed.
    this.overlay.addEventListener("pointerdown", (event) => event.preventDefault(), {signal})
    frame.addEventListener("pointermove", this.pointerMove, {signal})
    frame.addEventListener("pointerleave", () => { if (!this.drag && !this.menuTarget) this.scheduleHide() }, {signal})
    // Tables scroll horizontally inside their wrapper; scroll does not bubble, so capture it.
    frame.addEventListener("scroll", () => (this.drag ? this.updateDrop() : this.schedule()), {signal, capture: true})
    window.addEventListener("resize", () => this.schedule(), {signal})
    window.addEventListener("pointerdown", (event) => {
      // The pointer is about to focus what it pressed; do not pull focus back.
      if (this.menuTarget && !this.overlay.contains(event.target as Node)) this.closeMenu(false)
    }, {signal, capture: true})
    // Capture phase: Escape closes the menu without also widening the editor selection.
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !this.menuTarget || this.guard.active) return
      event.preventDefault()
      event.stopImmediatePropagation()
      this.closeMenu()
      this.view.focus()
    }, {signal, capture: true})
    this.menu.addEventListener("keydown", this.menuKey, {signal})
    for (const grip of [b.rowGrip, b.colGrip]) {
      grip.addEventListener("pointerdown", this.startDrag, {signal})
      grip.addEventListener("pointermove", this.pointerDrag, {signal})
      grip.addEventListener("pointerup", (event) => { if (this.ownPointer(event)) this.endDrag(true) }, {signal})
      grip.addEventListener("pointercancel", (event) => { if (this.ownPointer(event)) this.endDrag(false) }, {signal})
      grip.addEventListener("lostpointercapture", (event) => { if (this.ownPointer(event)) this.endDrag(false) }, {signal})
      // Pills: a tap (or Enter/Space) opens the pill's menu; the click that ends a drag does not.
      grip.addEventListener("click", (event) => {
        if (!this.persistent()) return
        // A touch drag may end without a click, leaving `pressMoved` set; a keyboard
        // click (detail 0) never ends a drag.
        const moved = event.detail !== 0 && this.pressMoved
        this.pressMoved = false
        if (moved) return
        const axis: Axis = grip === b.rowGrip ? "row" : "col"
        if (this.menuTarget && this.menuAxis === axis) { this.closeMenu(); this.view.focus(); return }
        this.closeMenu(false)
        this.openMenu(axis)
      }, {signal})
    }
    for (const {item, command} of this.menuActions) {
      item.addEventListener("click", () => {
        const t = this.menuTarget
        this.closeMenu()
        if (t) command(t)(this.view.state, this.view.dispatch)
        this.view.focus()
      }, {signal})
    }
    this.on(b.rowDelete, (t) => deleteRowAt(t.tablePos, t.row))
    this.on(b.rowAdd, (t) => addRowAt(t.tablePos, t.row + 1, t.col))
    this.on(b.colDelete, (t) => deleteColumnAt(t.tablePos, t.col))
    this.on(b.colAdd, (t) => addColumnAt(t.tablePos, t.col + 1))
    b.colAlign.addEventListener("click", () => {
      if (!this.menuTarget) { this.openMenu(); return }
      this.closeMenu()
      this.view.focus()
    }, {signal})
    for (const {align, item} of this.menuItems) {
      item.addEventListener("click", () => {
        const t = this.menuTarget
        this.closeMenu()
        if (t) setColumnAlign(t.tablePos, t.col, align)(this.view.state, this.view.dispatch)
        this.view.focus()
      }, {signal})
    }
    document.addEventListener("focusin", () => this.schedule(), {signal})
    document.addEventListener("focusout", () => this.schedule(), {signal})
    window.addEventListener("focus", () => { this.windowFocused = true; this.schedule() }, {signal})
    window.addEventListener("blur", () => {
      this.windowFocused = false
      if (this.persistent()) { this.endDrag(false); this.closeMenu(false); this.overlay.hidden = true }
    }, {signal})
    this.resize.observe(view.dom)
    this.setInteraction(interaction)
  }

  setActive(active: boolean): void {
    this.active = active
    if (!active) {
      this.closeMenu(false)
      this.invalidate()
      cancelAnimationFrame(this.renderFrame)
      this.renderFrame = 0
      this.cancelHide()
      this.overlay.hidden = true
    } else this.schedule()
  }

  private enabled(): boolean {
    return this.active && this.view.editable && this.view.dom.isConnected
  }

  setInteraction(interaction: EditorInteraction): void {
    this.interaction = interaction
    this.hover = null
    this.overlay.dataset.mode = this.persistent() ? "focused" : "hover"
    for (const grip of [this.buttons.rowGrip, this.buttons.colGrip]) {
      if (this.persistent()) grip.setAttribute("aria-haspopup", "menu")
      else grip.removeAttribute("aria-haspopup")
    }
    this.render()
  }

  /** Called after every dispatched transaction. */
  update(transactions: readonly Transaction[] = []): void {
    if (transactions.some((tr) => tr.docChanged)) {
      // Moves commit after the drag ends, so a change during a drag came from elsewhere.
      this.endDrag(false)
      this.closeMenu()
      if (this.hover) {
        const tablePos = transactions.reduce((pos, tr) => tr.mapping.map(pos, 1), this.hover.tablePos)
        this.hover = {...this.hover, tablePos}
      }
    }
    this.schedule()
  }

  /** The document was replaced: positions are meaningless now. */
  invalidate(): void {
    this.endDrag(false)
    this.closeMenu()
    this.hover = null
    this.schedule()
  }

  destroy(): void {
    this.nativeActionMenu.dispose()
    this.endDrag(false)
    this.listeners.abort()
    clearTimeout(this.hideTimer)
    cancelAnimationFrame(this.frameId)
    cancelAnimationFrame(this.renderFrame)
    this.resize.disconnect()
    this.overlay.remove()
  }

  private on(target: HTMLButtonElement, action: (t: Target) => Command): void {
    target.addEventListener("click", () => {
      const active = this.target()
      this.closeMenu()
      if (active) action(active)(this.view.state, this.view.dispatch)
      this.view.focus()
    }, {signal: this.listeners.signal})
  }

  /** Persistent (touch) handles: one pill per axis for the focused cell, its other actions in a menu. */
  private persistent(): boolean {
    return this.interaction.blockHandles === "on-focus"
  }

  private target(): Target | null {
    if (this.drag) return this.drag
    if (this.persistent()) {
      const active = document.activeElement
      const inCell = active instanceof Element && this.view.dom.contains(active)
        && active.closest(".tableWrapper") && !active.closest("[data-editor-interactive]")
      if (!this.windowFocused || !active || (active !== this.view.dom && !inCell && !this.overlay.contains(active))) return null
    }
    if (this.menuTarget) return this.menuTarget
    const focus = selectedCell(this.view.state)
    const focused = focus && {tablePos: focus.pos, row: focus.row, col: focus.col}
    if (this.persistent()) return focused
    const hover = this.hover && tableAt(this.view.state.doc, this.hover.tablePos) ? this.hover : null
    return hover ?? focused
  }

  private pointerMove = (event: PointerEvent): void => {
    if (!this.enabled()) return
    if (event.target instanceof Element && event.target.closest("[data-editor-interactive]")) {
      this.hover = null
      this.overlay.hidden = true
      return
    }
    if (this.drag || this.menuTarget || event.pointerType === "touch" || this.persistent()) return
    // A block drag is active: handles stay where they are until it ends.
    if (this.guard.active) return
    // On a handle bar: keep the row/column it belongs to.
    if (this.overlay.contains(event.target as Node)) { this.cancelHide(); return }
    const next = this.hoverAt(event.clientX, event.clientY)
    if (!next) { this.scheduleHide(); return }
    this.cancelHide()
    if (next.tablePos !== this.hover?.tablePos || next.row !== this.hover.row || next.col !== this.hover.col) {
      this.hover = next
      this.render()
    }
  }

  /** Inside the table both handles follow the pointer. In the strip to its left only
   * the row follows; the other axis keeps its previous value. The space above the
   * table is the previous block's text, so it never brings the column bar up.
   * Near a visible bar nothing re-targets (see `barZones`). */
  private hoverAt(x: number, y: number): Target | null {
    for (const table of this.view.dom.querySelectorAll("table")) {
      const first = table.rows[0]?.cells[0]
      const cell = first && cellAtResolved(this.view.state.doc.resolve(this.view.posAtDOM(first, 0)))
      const dom = cell && this.tableDOM(cell.pos)
      if (!cell || !dom) continue
      const {rect, visible} = dom
      const previous = this.hover?.tablePos === cell.pos && !this.overlay.hidden ? this.hover : null
      const zones = previous && this.barZones(visible, rect)
      const keepRow = !!zones && insideBox(zones.row, x, y)
      const keepCol = !!zones && insideBox(zones.col, x, y)
      const inRows = y >= rect.top && y < rect.bottom
      const inCols = x >= visible.left && x < visible.right
      const inLeft = inRows && x >= visible.left - LEFT_STRIP && x < visible.left
      if (!(inRows && inCols) && !inLeft && !keepRow && !keepCol) continue
      const row = keepRow ? previous!.row
        : inRows && !keepCol ? spanAt([...table.rows].map((item) => item.getBoundingClientRect().top), y) : previous?.row ?? 0
      const col = keepCol ? previous!.col
        : inCols && !keepRow ? spanAt([...table.rows[0].cells].map((item) => item.getBoundingClientRect().left), x) : previous?.col ?? 0
      return {tablePos: cell.pos, row, col}
    }
    return null
  }

  /** The row bar is taller than short rows and the column bar wider than narrow
   * columns, so its trash and + stick into neighbouring rows/columns. Around each bar,
   * and across the gap to the table edge, the pointer keeps that bar's row/column. */
  private barZones(visible: Box, table: DOMRect): {row: Box; col: Box} {
    const margin = 6
    const row = this.bars.row.getBoundingClientRect()
    const col = this.bars.col.getBoundingClientRect()
    const rightGutter = row.left >= visible.right - 0.5
    return {
      row: {left: rightGutter ? visible.right : row.left - margin,
        right: rightGutter ? row.right + margin : visible.left,
        top: row.top - margin, bottom: row.bottom + margin},
      col: {left: col.left - margin, right: col.right + margin, top: col.top - margin, bottom: table.top},
    }
  }

  /** Grace period so crossing a gap between the table and a handle never flickers. */
  private scheduleHide(): void {
    if (!this.hover || this.hideTimer) return
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = 0
      this.hover = null
      this.render()
    }, HIDE_DELAY)
  }

  private cancelHide(): void {
    clearTimeout(this.hideTimer)
    this.hideTimer = 0
  }

  /** Batch document and layout updates into one layout read per frame. */
  private schedule(): void {
    if (!this.enabled()) return
    if (this.renderFrame) return
    this.renderFrame = requestAnimationFrame(() => {
      this.renderFrame = 0
      this.render()
    })
  }

  private render(): void {
    if (!this.enabled()) { this.overlay.hidden = true; return }
    const t = this.target()
    const dom = t && this.tableDOM(t.tablePos)
    const model = t && tableAt(this.view.state.doc, t.tablePos)
    const row = dom?.table.rows[t!.row]
    const cell = row?.cells[t!.col]
    const header = dom?.table.rows[0]?.cells[t!.col]
    const shown = !!(t && dom && model && row && cell && header)
    if (this.overlay.hidden === shown) this.overlay.hidden = !shown
    if (!t || !dom || !model || !row || !cell || !header) { this.closeMenu(); return }
    const metadata = isFrontmatter(model.node)
    this.bars.col.style.display = metadata ? "none" : ""
    // Fit controls before measuring the bars so a changed gutter width is
    // reflected in this frame's placement.
    const o = this.origin()
    const {rect, visible} = dom
    const scrolled = visible.left > rect.left + 0.5
    // Sideways scrolling removes the cell's left padding from the visible
    // edge. Fit the entire row control in the remaining margin, not over text.
    const available = Math.max(0, visible.left - o.left - this.frame.scrollLeft)
    // Desktop controls fit between the shared grip rail and cell text:
    // four pixels outside the border, eleven inside its existing padding.
    const preferredRowWidth = this.persistent() ? 26 : CELL_INSET.left + BLOCK_HANDLE_GAP
    const rowControlWidth = scrolled ? Math.min(preferredRowWidth, available) : preferredRowWidth
    const rowWidth = `${rowControlWidth}px`
    for (const button of [this.buttons.rowGrip, this.buttons.rowDelete, this.buttons.rowAdd]) {
      if (button.style.width !== rowWidth) button.style.width = rowWidth
    }
    // A header-only table cannot move or delete its sole row. Keep only its
    // useful add action, so the bar fits without covering adjacent blocks.
    const headerOnly = !this.persistent() && dom.table.rows.length === 1
    this.buttons.rowGrip.hidden = this.buttons.rowDelete.hidden = headerOnly
    // Small editor fonts can make even two rows shorter than the full bar.
    // Fit its three buttons inside the table; focused pills keep their CSS size.
    const rowHeight = this.persistent() ? "" : `${headerOnly ? 22 : Math.min(22, (rect.height - 4) / 3)}px`
    for (const button of [this.buttons.rowGrip, this.buttons.rowDelete, this.buttons.rowAdd]) {
      if (button.style.height !== rowHeight) button.style.height = rowHeight
    }
    const rowRect = row.getBoundingClientRect()
    const colRect = header.getBoundingClientRect()
    const rowBar = {width: this.bars.row.offsetWidth, height: this.bars.row.offsetHeight}
    const colBar = {width: this.bars.col.offsetWidth, height: this.bars.col.offsetHeight}
    const frameLeft = this.frame.scrollLeft
    const frameRight = frameLeft + this.frame.clientWidth
    const menu = this.menuTarget ? {width: this.menu.offsetWidth, align: this.buttons.colAlign.offsetLeft} : null
    const colLeft = Math.max(colRect.left, visible.left)
    const colRight = Math.min(colRect.right, visible.right)
    // Keep the column bar over the visible part of the table and inside the frame.
    const centered = (colLeft + colRight) / 2 - colBar.width / 2
    const barLeft = Math.min(Math.max(centered, visible.left), visible.right - colBar.width) - o.left
    const colFit = Math.max(frameLeft, Math.min(barLeft, frameRight - colBar.width))
    const tableLeft = visible.left - o.left
    const tableTop = rect.top - o.top
    const rowTop = rowRect.top - o.top
    // Bars straddle the borders, covering only cell border and padding, so the gutter
    // keeps the table's block handle (on the header row's line). A table scrolled
    // sideways shows cell text right at the wrapper's edge: the row bar stays outside.
    const colBarTop = straddle(tableTop, colBar.height, CELL_INSET.top)
    // Sideways scrolling exposes text at the left edge, leaving no room for
    // both desktop controls and the shared block rail. Use the opposite gutter.
    const rowBarLeft = scrolled && !this.persistent()
      ? visible.right - o.left
      : straddle(tableLeft, rowBar.width, scrolled ? 0 : CELL_INSET.left, frameLeft)
    // Keep the column bar clear when its width forces it into the grip rail.
    const persistent = this.persistent()
    const wrapperLeft = dom.wrapper.getBoundingClientRect().left - o.left
    const grip = gripRight(wrapperLeft, blockHandleSize(persistent), BLOCK_HANDLE_GAP, frameLeft) - blockHandleIconInset(persistent)
    const crowded = !persistent && grip > straddle(tableLeft, rowBar.width, scrolled ? 0 : CELL_INSET.left, frameLeft)
    const colBarLeft = crowded ? Math.max(colFit, Math.min(grip + 2, frameRight - colBar.width)) : colFit
    const rowBarY = rowBarTop({start: rowTop, size: rowRect.height}, rowBar.height, {start: tableTop, size: rect.height})
    place(this.lines.row, tableLeft - 1, rowTop, 3, rowRect.height)
    this.lines.col.hidden = metadata || colRight <= colLeft
    place(this.lines.col, colLeft - o.left, tableTop - 1, Math.max(0, colRight - colLeft), 3)
    place(this.bars.row, rowBarLeft, rowBarY)
    place(this.bars.col, colBarLeft, colBarTop)
    if (menu && this.persistent() && this.menuAxis === "row") {
      place(this.menu, Math.min(rowBarLeft + rowBar.width + 4, frameRight - menu.width), rowBarY)
    } else if (menu) {
      place(this.menu, Math.max(frameLeft, Math.min(colBarLeft + menu.align, frameRight - menu.width)), colBarTop + colBar.height + 4)
    }
    this.refreshButtons(t, model)
  }

  private refreshButtons(t: Target, table: TableAt): void {
    const state = this.view.state
    const b = this.buttons
    b.rowDelete.disabled = !deleteRowAt(t.tablePos, t.row)(state)
    b.colDelete.disabled = !deleteColumnAt(t.tablePos, t.col)(state)
    setLabel(b.rowDelete, t.row === 0 ? "Header row cannot be deleted" : "Delete row")
    if (this.persistent()) {
      // A pill always opens its menu; only dragging it is refused (see `movable`).
      b.rowGrip.disabled = b.colGrip.disabled = false
      setLabel(b.rowGrip, t.row === 0 ? "Header row actions" : "Row actions, drag to move")
      setLabel(b.colGrip, "Column actions, drag to move")
      for (const {item, command} of this.menuActions) item.disabled = !command(t)(state)
    } else {
      b.rowGrip.disabled = !this.movable("row", t, table)
      b.colGrip.disabled = !this.movable("col", t, table)
      setLabel(b.rowGrip, t.row === 0 ? "Header row cannot be moved" : "Drag to move row")
    }
    setLabel(b.colDelete, b.colDelete.disabled ? "The last column stays; the block handle deletes the table" : "Delete column")
    const align = this.columnAlign(t)
    if (this.shownAlign !== align) {
      this.shownAlign = align
      b.colAlign.innerHTML = alignIcon(align)
      setLabel(b.colAlign, `Column alignment: ${align ?? "none"}`)
    }
  }

  /** The header row is pinned; a lone body row or column has nowhere to go. */
  private movable(axis: Axis, t: Target, table: TableAt): boolean {
    return axis === "row" ? t.row !== 0 && table.map.height >= 3 : !isFrontmatter(table.node) && table.map.width >= 2
  }

  private columnAlign(t: Target): Align {
    const table = tableAt(this.view.state.doc, t.tablePos)
    return table && t.col < table.map.width ? table.node.child(0).child(t.col).attrs.align ?? null : null
  }

  /** The column menu holds the alignments; a pill's menu also holds that pill's add and delete. */
  private openMenu(axis: Axis = "col", preferNative = true): void {
    const t = this.target()
    if (!t || this.drag) return
    if (axis === "col" && isFrontmatter(tableAt(this.view.state.doc, t.tablePos)?.node)) return
    if (preferNative) {
      this.closeMenu(false)
      const capturedDoc = this.view.state.doc
      const pills = this.persistent()
      const align = this.columnAlign(t)
      const actions = [
        ...(axis === "col" ? this.menuItems.map(({align: value, item}) => ({
          label: item.textContent!.trim(), checked: value === align,
          run: () => { setColumnAlign(t.tablePos, t.col, value)(this.view.state, this.view.dispatch); this.view.focus() },
        })) : []),
        ...(pills ? this.menuActions.filter(action => action.axis === axis).map(action => ({
          label: action.label,
          run: () => { action.command(t)(this.view.state, this.view.dispatch); this.view.focus() },
        })) : []),
      ]
      if (this.nativeActionMenu.show(actions,
        () => !this.listeners.signal.aborted && this.view.state.doc === capturedDoc && this.active && !this.guard.active,
        () => this.openMenu(axis, false))) return
    }
    this.menuTarget = {...t}
    this.menuAxis = axis
    const pills = this.persistent()
    const align = this.columnAlign(t)
    for (const {align: value, item} of this.menuItems) {
      item.setAttribute("aria-checked", String(value === align))
      item.hidden = axis !== "col"
    }
    for (const action of this.menuActions) action.item.hidden = !pills || action.axis !== axis
    this.menuSeparator.hidden = !pills || axis !== "col"
    this.menu.setAttribute("aria-label", axis === "col" ? (pills ? "Column actions" : "Column alignment") : "Row actions")
    this.menu.hidden = false
    const opener = pills ? (axis === "row" ? this.buttons.rowGrip : this.buttons.colGrip) : this.buttons.colAlign
    opener.setAttribute("aria-expanded", "true")
    this.render()
    const current = axis === "col" ? this.menuItems.find(({align: value}) => value === align)?.item : undefined
    ;(current ?? this.menuEntries()[0])?.focus({preventScroll: true})
  }

  private menuEntries(): HTMLButtonElement[] {
    return [...this.menuItems.map(({item}) => item), ...this.menuActions.map(({item}) => item)]
      .filter((item) => !item.hidden && !item.disabled)
  }

  /** Up/Down/Home/End move between the menu's items; Escape is handled in the capture phase. */
  private menuKey = (event: KeyboardEvent): void => {
    const items = this.menuEntries()
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === "ArrowDown" ? (index + 1) % items.length
      : event.key === "ArrowUp" ? (index - 1 + items.length) % items.length
        : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null
    if (next === null) return
    event.preventDefault()
    items[next].focus({preventScroll: true})
  }

  /**
   * A hidden menu cannot hold focus: when it had it (a document change closed
   * it), the editor takes it back instead of the page body.
   */
  private closeMenu(refocus = true): void {
    this.nativeActionMenu.dismiss()
    if (!this.menuTarget) return
    const focused = this.menu.contains(document.activeElement)
    this.menuTarget = null
    this.menu.hidden = true
    for (const opener of [this.buttons.colAlign, this.buttons.rowGrip, this.buttons.colGrip]) {
      if (opener.hasAttribute("aria-expanded")) opener.setAttribute("aria-expanded", "false")
    }
    if (refocus && focused) this.view.focus()
  }

  /** Client coordinates of the overlay origin: the scroll container's content box corner. */
  private origin(): {left: number; top: number} {
    const rect = this.frame.getBoundingClientRect()
    return {left: rect.left + this.frame.clientLeft - this.frame.scrollLeft,
      top: rect.top + this.frame.clientTop - this.frame.scrollTop}
  }

  private ownPointer(event: PointerEvent): boolean {
    return this.drag != null && event.pointerId === this.drag.pointerId
  }

  private tableDOM(tablePos: number): TableDOM | null {
    const wrapper = this.view.nodeDOM(tablePos)
    const table = wrapper instanceof HTMLElement ? wrapper.querySelector(":scope > table") : null
    if (!(wrapper instanceof HTMLElement) || !(table instanceof HTMLTableElement)) return null
    const rect = table.getBoundingClientRect()
    const outer = wrapper.getBoundingClientRect()
    // A wide table scrolls inside the wrapper: only the part within its content box shows.
    const left = outer.left + wrapper.clientLeft
    const right = outer.left + wrapper.clientLeft + wrapper.clientWidth
    return {wrapper, table, rect,
      visible: {left: Math.max(rect.left, left), right: Math.min(rect.right, right), top: rect.top, bottom: rect.bottom}}
  }

  private startDrag = (event: PointerEvent): void => {
    const grip = event.currentTarget as HTMLButtonElement
    const t = this.target()
    if (this.drag || !t || grip.disabled || event.button !== 0) return
    const axis: Axis = grip === this.buttons.rowGrip ? "row" : "col"
    const pills = this.persistent()
    if (pills) {
      // A pill press is a tap (its click opens the menu) until it moves past TAP_SLOP.
      this.pressMoved = false
      const table = tableAt(this.view.state.doc, t.tablePos)
      if (!table || !this.movable(axis, t, table)) return
    }
    if (!this.guard.claim(this.dragOwner)) return
    if (!pills) this.closeMenu()
    this.drag = {...t, axis, pointerId: event.pointerId, grip, drop: null,
      x: event.clientX, y: event.clientY, originX: event.clientX, originY: event.clientY, lastFrame: performance.now()}
    grip.setPointerCapture(event.pointerId)
    this.overlay.classList.add("is-dragging")
    this.updateDrop()
    this.frameId = requestAnimationFrame(this.autoScroll)
  }

  private pointerDrag = (event: PointerEvent): void => {
    if (!this.ownPointer(event)) return
    const drag = this.drag!
    drag.x = event.clientX
    drag.y = event.clientY
    if (this.persistent() && !this.pressMoved && Math.hypot(drag.x - drag.originX, drag.y - drag.originY) > TAP_SLOP) {
      this.pressMoved = true
      // The open menu held focus: the editor takes it back rather than the page body.
      this.closeMenu()
    }
    this.updateDrop()
  }

  /** A pill press becomes a drag only once it moves; before that it shows nothing and drops nothing. */
  private tapPending(): boolean {
    return this.persistent() && !this.pressMoved
  }

  /** Near an edge, rows scroll the document and columns scroll a horizontally overflowing table. */
  private autoScroll = (now: number): void => {
    const drag = this.drag
    const dom = drag && this.tableDOM(drag.tablePos)
    if (!drag || !dom) return
    const elapsed = Math.min(40, Math.max(0, now - drag.lastFrame)) / 1000
    drag.lastFrame = now
    if (this.tapPending()) {
      // Not a drag yet: no edge scroll.
    } else if (drag.axis === "row") {
      const rect = this.frame.getBoundingClientRect()
      const viewport = window.visualViewport
      const top = Math.max(rect.top, viewport?.offsetTop ?? 0)
      const bottom = Math.min(rect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight))
      const speed = edgeScrollSpeed(drag.y, top, bottom)
      if (speed) this.frame.scrollTop += speed * elapsed
    } else if (dom.wrapper.scrollWidth > dom.wrapper.clientWidth) {
      const speed = edgeScrollSpeed(drag.x, dom.visible.left, dom.visible.right)
      if (speed) dom.wrapper.scrollLeft += speed * elapsed
    }
    this.updateDrop()
    this.frameId = requestAnimationFrame(this.autoScroll)
  }

  private updateDrop(): void {
    const drag = this.drag
    const dom = drag && this.tableDOM(drag.tablePos)
    if (!drag || !dom) return
    const o = this.origin()
    const {rect, visible, table} = dom
    const items = drag.axis === "row" ? [...table.rows] : [...table.rows[0].cells]
    const rects = items.map((item) => item.getBoundingClientRect())
    const edges = drag.axis === "row"
      ? [...rects.map((r) => r.top), rects.at(-1)!.bottom]
      : [...rects.map((r) => r.left), rects.at(-1)!.right]
    const from = drag.axis === "row" ? drag.row : drag.col
    const boundary = nearestBoundary(edges, drag.axis === "row" ? drag.y : drag.x)
    const pending = this.tapPending()
    drag.drop = pending ? null : drag.axis === "row" ? rowDropIndex(from, boundary) : dropIndex(from, boundary)
    const source = rects[from]
    const width = visible.right - visible.left
    // Reads above, writes below: render reads before its own writes.
    this.render()
    if (drag.axis === "row") {
      place(this.shade, visible.left - o.left, source.top - o.top, width, source.height)
      place(this.indicator, visible.left - o.left, edges[boundary] - o.top - 1, width, 3)
    } else {
      const left = Math.max(source.left, visible.left)
      place(this.shade, left - o.left, rect.top - o.top, Math.max(0, Math.min(source.right, visible.right) - left), rect.height)
      const x = Math.min(Math.max(edges[boundary], visible.left), visible.right)
      place(this.indicator, x - o.left - 1, rect.top - o.top, 3, rect.height)
    }
    this.indicator.hidden = drag.drop == null
    this.shade.hidden = pending
  }

  private endDrag(commit: boolean): void {
    const drag = this.drag
    if (!drag) return
    this.drag = null
    this.guard.release(this.dragOwner)
    cancelAnimationFrame(this.frameId)
    if (drag.grip.hasPointerCapture(drag.pointerId)) drag.grip.releasePointerCapture(drag.pointerId)
    this.overlay.classList.remove("is-dragging")
    this.indicator.hidden = this.shade.hidden = true
    if (commit && drag.drop != null) {
      const from = drag.axis === "row" ? drag.row : drag.col
      const move = drag.axis === "row" ? moveRowAt : moveColumnAt
      move(drag.tablePos, from, drag.drop)(this.view.state, this.view.dispatch)
      this.view.focus()
    }
    this.render()
  }
}

function insideBox(box: Box, x: number, y: number): boolean {
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
}

function element(tag: string, className: string): HTMLElement {
  const node = document.createElement(tag)
  node.className = className
  return node
}

function button(variant: string, icon: string, label: string): HTMLButtonElement {
  const node = element("button", `table-handle-button ${variant}`.trim()) as HTMLButtonElement
  node.type = "button"
  node.innerHTML = icon
  setLabel(node, label)
  return node
}

function setLabel(node: HTMLElement, label: string): void {
  if (node.title === label) return
  node.title = label
  node.setAttribute("aria-label", label)
}

function place(node: HTMLElement, left: number, top: number, width?: number, height?: number): void {
  node.style.left = `${left}px`
  node.style.top = `${top}px`
  if (width != null) node.style.width = `${width}px`
  if (height != null) node.style.height = `${height}px`
}
