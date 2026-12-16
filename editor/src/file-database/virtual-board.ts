import type {FileDatabaseRecord} from "../file-database-api.js"

interface BoardColumn {column: HTMLElement; records: FileDatabaseRecord[]}
const ESTIMATED_HEIGHT = 160
const OVERSCAN = 600

/** Keeps the board in the surrounding document's scroll flow, including embedded views. */
export function createVirtualBoard(board: HTMLElement, cards: {
  mount(record: FileDatabaseRecord): HTMLElement
  unmount(id: string): void
}) {
  let columns: BoardColumn[] = []
  const mounted = new Map<string, HTMLElement>()
  const heights = new Map<string, number>()
  const spacers = new Set<HTMLElement>()
  let frame = 0
  let destroyed = false
  let dragCard: HTMLElement | null = null
  let focusId: string | null = null
  let measuredWidth = 0
  const schedule = () => {
    if (!destroyed && !frame) frame = requestAnimationFrame(() => {frame = 0; render()})
  }
  const observer = new ResizeObserver(entries => {
    let changed = false
    for (const entry of entries) {
      const card = entry.target as HTMLElement
      const id = card.dataset.recordId
      if (!id) {
        if (entry.contentRect.width !== measuredWidth) {
          measuredWidth = entry.contentRect.width
          heights.clear()
          changed = true
        }
        continue
      }
      const height = card.getBoundingClientRect().height + parseFloat(getComputedStyle(card).marginBottom || "0")
      if (height > 0 && Math.abs((heights.get(id) ?? ESTIMATED_HEIGHT) - height) > .5) {
        heights.set(id, height)
        changed = true
      }
    }
    if (changed) schedule()
  })
  for (const card of board.querySelectorAll<HTMLElement>(".file-database-card[data-record-id]")) {
    mounted.set(card.dataset.recordId!, card)
    observer.observe(card)
  }
  function viewport(): {top: number; bottom: number} {
    let top = 0
    let bottom = window.innerHeight
    // Horizontal board overflow must not create an independent vertical viewport.
    for (let parent = board.parentElement; parent; parent = parent.parentElement) {
      if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) continue
      const rect = parent.getBoundingClientRect()
      top = Math.max(top, rect.top + parent.clientTop)
      bottom = Math.min(bottom, rect.top + parent.clientTop + parent.clientHeight)
    }
    return {top: top - OVERSCAN, bottom: bottom + OVERSCAN}
  }
  function spacer(height: number): HTMLElement {
    const element = document.createElement("div")
    element.className = "database-board-spacer"
    element.setAttribute("aria-hidden", "true")
    element.style.cssText = `height:${height}px;flex:0 0 ${height}px;pointer-events:none;overflow-anchor:none`
    spacers.add(element)
    return element
  }
  function render(): void {
    if (destroyed) return
    const bounds = viewport()
    const retained = new Set<string>()
    const active = document.activeElement
    const layouts = columns.map(({column, records}) => {
      const heading = column.querySelector("h2")!
      const columnBounds = column.getBoundingClientRect()
      const boardBounds = board.getBoundingClientRect()
      const horizontal = columnBounds.right >= Math.max(0, boardBounds.left) - 200
        && columnBounds.left <= Math.min(window.innerWidth, boardBounds.left + board.clientWidth) + 200
      const firstY = heading.getBoundingClientRect().bottom + parseFloat(getComputedStyle(heading).marginBottom || "0")
      let y = firstY
      return {column, entries: records.map(record => {
        const height = heights.get(record.id) ?? ESTIMATED_HEIGHT
        const card = mounted.get(record.id)
        const visible = (horizontal && y + height >= bounds.top && y <= bounds.bottom)
          || record.id === focusId || !!card && (card.contains(active) || card === dragCard)
        y += height
        return {record, height, visible}
      })}
    })
    for (const {entries} of layouts) for (const entry of entries) if (entry.visible) retained.add(entry.record.id)
    for (const [id, card] of mounted) {
      if (retained.has(id)) continue
      observer.unobserve(card)
      cards.unmount(id)
      mounted.delete(id)
    }
    for (const element of spacers) element.remove()
    spacers.clear()
    for (const {column, entries} of layouts) {
      const add = column.querySelector(".file-database-add-record")!
      let cursor = column.querySelector("h2")!.nextSibling
      let skippedHeight = 0
      const insert = (element: HTMLElement) => {
        if (cursor !== element) column.insertBefore(element, cursor ?? add)
        cursor = element.nextSibling
      }
      for (const {record, height, visible} of entries) {
        if (!visible) {skippedHeight += height; continue}
        if (skippedHeight) {insert(spacer(skippedHeight)); skippedHeight = 0}
        let card = mounted.get(record.id)
        if (!card) {
          card = cards.mount(record)
          card.dataset.recordId = record.id
          mounted.set(record.id, card)
          observer.observe(card)
        }
        insert(card)
      }
      if (skippedHeight) insert(spacer(skippedHeight))
    }
    // Moving a keyed card between spacer runs can temporarily clear native focus.
    if (active instanceof HTMLElement && active.isConnected && board.contains(active) && document.activeElement !== active) {
      active.focus({preventScroll: true})
    }
  }
  function focusRecord(record: FileDatabaseRecord, backwards: boolean): void {
    focusId = record.id
    render()
    const card = mounted.get(record.id)!
    const controls = card.querySelectorAll<HTMLElement>("button:not(:disabled),select:not(:disabled)")
    const target = backwards ? controls[controls.length - 1] : controls[0]
    target?.focus({preventScroll: true})
    card.scrollIntoView({block: "nearest", inline: "nearest"})
    focusId = null
    schedule()
  }
  function keydown(event: KeyboardEvent): void {
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return
    const target = event.target as HTMLElement
    const group = columns.find(({column}) => column.contains(target))
    if (!group?.records.length) return
    const card = target.closest<HTMLElement>(".file-database-card")
    let next: FileDatabaseRecord | undefined
    if (card) {
      const controls = [...card.querySelectorAll<HTMLElement>("button:not(:disabled),select:not(:disabled)")]
      const boundary = event.shiftKey ? controls[0] : controls[controls.length - 1]
      if (target !== boundary) return
      const index = group.records.findIndex(record => record.id === card.dataset.recordId)
      next = group.records[index + (event.shiftKey ? -1 : 1)]
    } else if (!event.shiftKey && target.matches("h2")) next = group.records[0]
    else if (event.shiftKey && target.matches(".file-database-add-record")) next = group.records[group.records.length - 1]
    if (!next) return
    event.preventDefault()
    focusRecord(next, event.shiftKey)
  }
  function pointerdown(event: PointerEvent): void {
    dragCard = (event.target as Element).closest<HTMLElement>(".file-database-card")
  }
  function pointerend(): void {dragCard = null; schedule()}
  board.addEventListener("keydown", keydown)
  board.addEventListener("pointerdown", pointerdown, true)
  document.addEventListener("pointerup", pointerend)
  document.addEventListener("pointercancel", pointerend)
  document.addEventListener("scroll", schedule, true)
  window.addEventListener("resize", schedule)
  board.addEventListener("focusout", schedule)
  observer.observe(board)
  return {
    update(fresh: BoardColumn[]): void {
      columns = fresh
      const ids = new Set(fresh.flatMap(group => group.records.map(record => record.id)))
      for (const id of heights.keys()) if (!ids.has(id)) heights.delete(id)
      render()
    },
    destroy(): void {
      destroyed = true
      cancelAnimationFrame(frame)
      observer.disconnect()
      board.removeEventListener("keydown", keydown)
      board.removeEventListener("pointerdown", pointerdown, true)
      document.removeEventListener("pointerup", pointerend)
      document.removeEventListener("pointercancel", pointerend)
      document.removeEventListener("scroll", schedule, true)
      window.removeEventListener("resize", schedule)
      board.removeEventListener("focusout", schedule)
      for (const element of spacers) element.remove()
      spacers.clear()
      mounted.clear()
      heights.clear()
    },
  }
}
