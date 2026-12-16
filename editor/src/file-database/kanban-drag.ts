import type {FileDatabaseRecord, RecordStatus} from "../file-database-api.js"

const DRAG_THRESHOLD = 6

/** A drag belongs to this mounted board; its original file version remains authoritative. */
export function createKanbanDrag(options: {
  canMutate(): boolean
  value?(record: FileDatabaseRecord): string
  canMove?(record: FileDatabaseRecord): boolean
  move(record: FileDatabaseRecord, status: RecordStatus): Promise<boolean>
}) {
  let pending: {
    record: FileDatabaseRecord
    card: HTMLElement
    pointerId: number
    startX: number
    startY: number
  } | null = null
  let active: {record: FileDatabaseRecord; card: HTMLElement; pointerId: number} | null = null
  let highlighted: HTMLElement | null = null
  let ghost: HTMLElement | null = null
  let grabOffset = {x: 0, y: 0}
  let disposed = false
  const columns = new WeakMap<HTMLElement, RecordStatus>()

  function clear(): void {
    const previous = active
    active?.card.classList.remove("database-card-dragging")
    highlighted?.classList.remove("database-column-drop-target")
    ghost?.remove()
    ghost = null
    pending = null
    active = null
    highlighted = null
    if (previous?.card.hasPointerCapture(previous.pointerId)) {
      previous.card.releasePointerCapture(previous.pointerId)
    }
  }
  function highlight(column: HTMLElement | null): void {
    if (column === highlighted) return
    highlighted?.classList.remove("database-column-drop-target")
    highlighted = column
    highlighted?.classList.add("database-column-drop-target")
  }
  function positionGhost(x: number, y: number): void {
    if (!ghost) return
    ghost.style.left = `${x - grabOffset.x}px`
    ghost.style.top = `${y - grabOffset.y}px`
  }
  function createGhost(card: HTMLElement, pointerX: number, pointerY: number, startX: number, startY: number): void {
    const bounds = card.getBoundingClientRect()
    grabOffset = {x: startX - bounds.left, y: startY - bounds.top}
    ghost = card.cloneNode(true) as HTMLElement
    ghost.classList.remove("database-card-dragging")
    ghost.classList.add("database-card-drag-ghost")
    ghost.setAttribute("aria-hidden", "true")
    ghost.inert = true
    ghost.style.width = `${bounds.width}px`
    document.body.append(ghost)
    positionGhost(pointerX, pointerY)
  }
  function columnAt(x: number, y: number): {column: HTMLElement; status: RecordStatus} | null {
    const target = document.elementFromPoint(x, y)
    const column = target?.closest<HTMLElement>(".file-database-column")
    const status = column ? columns.get(column) : undefined
    if (!column || status === undefined) return null
    const board = column.parentElement!
    const bounds = board.getBoundingClientRect()
    const left = bounds.left + board.clientLeft
    const top = bounds.top + board.clientTop
    if (x < left || x >= left + board.clientWidth || y < top || y >= top + board.clientHeight) return null
    return {column, status}
  }
  function start(event: PointerEvent): void {
    if (active) {
      if (event.pointerId !== active.pointerId) return
      if (!active.card.isConnected || !options.canMutate()) {
        clear()
        return
      }
      event.preventDefault()
      positionGhost(event.clientX, event.clientY)
      const target = columnAt(event.clientX, event.clientY)
      highlight(target && target.status !== (options.value?.(active.record) ?? active.record.status) ? target.column : null)
      return
    }
    if (!pending || event.pointerId !== pending.pointerId) return
    if (!pending.card.isConnected || !options.canMutate()) {
      clear()
      return
    }
    const distance = Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY)
    if (distance < DRAG_THRESHOLD) return

    const source = pending
    active = {record: source.record, card: source.card, pointerId: source.pointerId}
    pending = null
    createGhost(source.card, event.clientX, event.clientY, source.startX, source.startY)
    try {
      source.card.setPointerCapture(event.pointerId)
    } catch {
      // Document-level pointer listeners still track the gesture if capture is unavailable.
    }
    source.card.classList.add("database-card-dragging")
    event.preventDefault()
    const target = columnAt(event.clientX, event.clientY)
    highlight(target && target.status !== (options.value?.(source.record) ?? source.record.status) ? target.column : null)
  }
  function finish(event: PointerEvent): void {
    if (pending?.pointerId === event.pointerId && !active) {
      pending = null
      return
    }
    if (!active || event.pointerId !== active.pointerId) return

    const source = active
    const target = columnAt(event.clientX, event.clientY)
    const status = target?.status
    event.preventDefault()
    clear()
    source.card.dataset.suppressClick = "true"
    window.setTimeout(() => delete source.card.dataset.suppressClick, 0)
    if (status !== undefined && status !== (options.value?.(source.record) ?? source.record.status) && options.canMutate()) {
      void options.move(source.record, status)
    }
  }
  function cancel(event: PointerEvent): void {
    if (pending?.pointerId === event.pointerId || active?.pointerId === event.pointerId) clear()
  }

  document.addEventListener("pointermove", start, {passive: false})
  document.addEventListener("pointerup", finish)
  document.addEventListener("pointercancel", cancel)

  return {
    bindCard(card: HTMLElement, currentRecord: FileDatabaseRecord | (() => FileDatabaseRecord)): void {
      card.dataset.movable = String(options.canMutate())
      card.draggable = false
      card.addEventListener("pointerdown", event => {
        const record = typeof currentRecord === "function" ? currentRecord() : currentRecord
        if (disposed || !options.canMutate() || options.canMove?.(record) === false || event.button !== 0 || !event.isPrimary) return
        const target = event.target instanceof Element ? event.target : null
        const control = target?.closest("select, input, textarea, button")
        if (control && !control.closest(".file-database-record-title")) return
        clear()
        pending = {
          record: {...record},
          card,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
        }
        event.stopPropagation()
      }, {capture: true})
      card.addEventListener("click", event => {
        if (card.dataset.suppressClick !== "true") return
        delete card.dataset.suppressClick
        event.preventDefault()
        event.stopImmediatePropagation()
      }, {capture: true})
      card.addEventListener("dragstart", event => {
        event.preventDefault()
        event.stopPropagation()
      })
    },
    bindColumn(column: HTMLElement, status: RecordStatus): void {
      columns.set(column, status)
    },
    clear,
    destroy(): void {
      clear()
      disposed = true
      document.removeEventListener("pointermove", start)
      document.removeEventListener("pointerup", finish)
      document.removeEventListener("pointercancel", cancel)
    },
  }
}
