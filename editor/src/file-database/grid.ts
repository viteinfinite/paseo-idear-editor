import {databaseFields, recordField, editableRecordField, type FileDatabaseFields, type FileDatabaseRecord} from "../file-database-api.js"

export type DatabaseGridField = string
export interface DatabaseGridCell {recordId: string; field: DatabaseGridField}
interface GridState {busy: boolean; failed: boolean; editable: boolean}
interface CellEdit {
  record: FileDatabaseRecord
  field: DatabaseGridField
  input: HTMLInputElement | HTMLSelectElement
  cell: HTMLTableCellElement
  saving: boolean
  error: boolean
}
const VIRTUALIZE_AFTER = 200
const ROW_OVERSCAN = 8

const labels: Record<string, string> = {title: "Document", status: "Status", owner: "Owner", channel: "Channel", due: "Due"}

function fieldLabel(field: string): string {return Object.hasOwn(labels, field) ? labels[field]! : field}

/** Cell navigation is independent of DOM positions and survives authoritative refreshes. */
export function nextDatabaseGridCell(records: readonly FileDatabaseRecord[], selected: DatabaseGridCell, key: string, configuredFields: readonly string[] = []): DatabaseGridCell {
  let row = Math.max(0, records.findIndex(record => record.id === selected.recordId))
  const fields = databaseFields(records, configuredFields)
  let column = fields.indexOf(selected.field)
  if (key === "ArrowLeft") column -= 1
  if (key === "ArrowRight") column += 1
  if (key === "ArrowUp") row -= 1
  if (key === "ArrowDown") row += 1
  if (key === "Home") column = 0
  if (key === "End") column = fields.length - 1
  if (key === "Tab" || key === "Shift+Tab") {
    column += key === "Tab" ? 1 : -1
    if (column >= fields.length && row < records.length - 1) {row += 1; column = 0}
    if (column < 0 && row > 0) {row -= 1; column = fields.length - 1}
  }
  row = Math.max(0, Math.min(records.length - 1, row))
  column = Math.max(0, Math.min(fields.length - 1, column))
  return {recordId: records[row]?.id ?? selected.recordId, field: fields[column]!}
}

export function createDatabaseGrid(options: {
  label: string
  configuredFields?: () => string[]
  readOnlyField?: (field: string) => boolean
  openRecord(id: string): void
  commit(record: FileDatabaseRecord, fields: FileDatabaseFields): Promise<boolean>
}) {
  const element = document.createElement("table")
  element.className = "database-grid"
  element.setAttribute("role", "grid")
  element.setAttribute("aria-label", `${options.label} records`)
  let fields: string[] = ["title"]
  const head = document.createElement("thead")
  const header = document.createElement("tr")
  header.setAttribute("role", "row")
  header.setAttribute("aria-rowindex", "1")
  for (const field of fields) {
    const cell = document.createElement("th")
    cell.scope = "col"
    cell.setAttribute("role", "columnheader")
    cell.textContent = fieldLabel(field)
    header.append(cell)
  }
  head.append(header)
  const body = document.createElement("tbody")
  element.append(head, body)
  const rows = new Map<string, HTMLTableRowElement>()
  const renderedValues = new WeakMap<HTMLTableCellElement, string>()
  let records: FileDatabaseRecord[] = []
  let state: GridState = {busy: false, failed: false, editable: true}
  let selected: DatabaseGridCell | null = null
  let selectedCell: HTMLTableCellElement | null = null
  let edit: CellEdit | null = null
  let disposed = false
  let rowHeight = 36
  let viewportFrame = 0
  let recordPositions = new Map<string, number>()
  const spacers = new Map<string, HTMLTableRowElement>()

  function scheduleViewport(): void {
    if (disposed || viewportFrame || records.length <= VIRTUALIZE_AFTER) return
    viewportFrame = requestAnimationFrame(() => {
      viewportFrame = 0
      if (!disposed) renderRows()
    })
  }
  // The horizontal table wrapper need not be the vertical scrolling surface.
  window.addEventListener("scroll", scheduleViewport, true)
  window.addEventListener("resize", scheduleViewport)
  const resizeObserver = new ResizeObserver(scheduleViewport)
  const observedAncestors = new Set<HTMLElement>()
  resizeObserver.observe(element)

  function visibleIndices(): number[] {
    if (records.length <= VIRTUALIZE_AFTER) return records.map((_, index) => index)
    let top = 0
    let bottom = window.innerHeight
    const ancestors = new Set<HTMLElement>()
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      ancestors.add(parent)
      if (!observedAncestors.has(parent)) {resizeObserver.observe(parent); observedAncestors.add(parent)}
      if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) continue
      const bounds = parent.getBoundingClientRect()
      top = Math.max(top, bounds.top + parent.clientTop)
      bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight)
    }
    for (const ancestor of observedAncestors) if (!ancestors.has(ancestor)) {resizeObserver.unobserve(ancestor); observedAncestors.delete(ancestor)}
    const bodyTop = head.getBoundingClientRect().bottom
    const start = Math.max(0, Math.min(records.length - 1, Math.floor((top - bodyTop) / rowHeight) - ROW_OVERSCAN))
    const end = Math.min(records.length, Math.max(start + 1, Math.ceil((Math.max(top, bottom) - bodyTop) / rowHeight) + ROW_OVERSCAN))
    const indices = new Set<number>()
    for (let index = start; index < end; index++) indices.add(index)
    const focused = document.activeElement instanceof Element && element.contains(document.activeElement)
      ? document.activeElement.closest<HTMLElement>("[data-record-id]")?.dataset.recordId : undefined
    for (const id of [selected?.recordId, edit?.record.id, focused]) {
      const index = id === undefined ? undefined : recordPositions.get(id)
      if (index !== undefined) indices.add(index)
    }
    return [...indices].sort((a, b) => a - b)
  }
  function spacer(start: number, end: number): HTMLTableRowElement {
    const key = `${start}:${end}`
    let row = spacers.get(key)
    if (!row) {
      row = document.createElement("tr")
      row.dataset.gridSpacer = key
      row.setAttribute("aria-hidden", "true")
      row.setAttribute("role", "presentation")
      const cell = document.createElement("td")
      cell.style.cssText = "padding:0;border:0;line-height:0;font-size:0"
      row.append(cell)
      spacers.set(key, row)
    }
    const height = `${(end - start) * rowHeight}px`
    row.style.height = height
    row.cells[0]!.style.height = height
    row.cells[0]!.colSpan = fields.length
    return row
  }
  function renderRows(): void {
    const focused = document.activeElement instanceof HTMLElement && element.contains(document.activeElement) ? document.activeElement : null
    const selection = focused instanceof HTMLInputElement ? [focused.selectionStart, focused.selectionEnd] : null
    const indices = visibleIndices()
    const mounted = new Set<string>()
    const nextNodes: HTMLTableRowElement[] = []
    let previous = 0
    for (const index of indices) {
      if (index > previous) nextNodes.push(spacer(previous, index))
      const record = records[index]!
      mounted.add(record.id)
      let row = rows.get(record.id)
      if (!row) {row = createRow(record); rows.set(record.id, row)}
      row.setAttribute("aria-rowindex", String(index + 2))
      for (const field of fields) {
        const cell = row.querySelector<HTMLTableCellElement>(`[data-field="${CSS.escape(field)}"]`)!
        cell.setAttribute("aria-label", `${fieldLabel(field)} for ${record.title}: ${recordField(record, field) || "empty"}`)
        cell.setAttribute("aria-readonly", String(!canEdit() || options.readOnlyField?.(field) || !editableRecordField(record, field)))
        renderCell(cell, record, field)
      }
      nextNodes.push(row)
      previous = index + 1
    }
    if (previous < records.length) nextNodes.push(spacer(previous, records.length))
    // A failed draft survives even when its file disappeared on reload.
    if (edit && !mounted.has(edit.record.id)) {
      const row = rows.get(edit.record.id)
      if (row) {row.removeAttribute("aria-rowindex"); nextNodes.push(row); mounted.add(edit.record.id)}
    }
    const retainedNodes = new Set(nextNodes)
    for (const [id, row] of rows) if (!mounted.has(id)) {row.remove(); rows.delete(id)}
    for (const [key, row] of spacers) if (!retainedNodes.has(row)) {row.remove(); spacers.delete(key)}
    for (const [index, row] of nextNodes.entries()) {
      const position = body.children[index]
      if (position !== row) body.insertBefore(row, position ?? null)
    }
    if (focused?.isConnected && document.activeElement !== focused && !focused.matches(":disabled")) {
      focused.focus({preventScroll: true})
      if (focused instanceof HTMLInputElement && selection && selection[0] !== null && selection[1] !== null) focused.setSelectionRange(selection[0]!, selection[1]!)
    }
    const sample = [...rows.values()].find(row => !row.querySelector(".database-grid-editing"))
    const measured = sample?.getBoundingClientRect().height ?? 0
    if (measured > 0 && Math.abs(measured - rowHeight) > 0.1) {
      rowHeight = measured
      scheduleViewport()
    }
  }

  function cellFor(target: DatabaseGridCell): HTMLTableCellElement | null {
    return rows.get(target.recordId)?.querySelector<HTMLTableCellElement>(`[data-field="${CSS.escape(target.field)}"]`) ?? null
  }
  function select(target: DatabaseGridCell, focus = true, scroll = true): void {
    selected = target
    if (!rows.has(target.recordId) && recordPositions.has(target.recordId)) renderRows()
    const cell = cellFor(target)
    const changed = selectedCell !== cell
    if (changed) {
      if (selectedCell) {
        selectedCell.tabIndex = -1
        selectedCell.setAttribute("aria-selected", "false")
      }
      selectedCell = cell
      if (cell) {
        cell.tabIndex = 0
        cell.setAttribute("aria-selected", "true")
      }
    }
    // focus fires synchronously; the already-selected cell must not repeat DOM work.
    if (focus && cell && document.activeElement !== cell) cell.focus({preventScroll: true})
    if (focus && scroll && changed) cell?.scrollIntoView({block: "nearest", inline: "nearest"})
    scheduleViewport()
  }
  async function requestSelection(target: DatabaseGridCell): Promise<void> {
    if (edit && (edit.record.id !== target.recordId || edit.field !== target.field) && !await commit()) return
    // A clicked cell is already visible. Only keyboard navigation needs nearest scrolling.
    if (!disposed) select(target, true, false)
  }
  function canEdit(): boolean {
    return state.editable && !state.busy && !state.failed
  }
  function startEdit(target: DatabaseGridCell, replacement?: string): void {
    if (edit || !canEdit()) return
    const record = records.find(record => record.id === target.recordId)
    const cell = cellFor(target)
    if (!record || !cell) return
    select(target, false)
    let input: HTMLInputElement | HTMLSelectElement
    if (options.readOnlyField?.(target.field) || !editableRecordField(record, target.field)) return
    input = document.createElement("input")
    input.type = "text"
    input.setAttribute("aria-label", `Edit ${fieldLabel(target.field)} for ${record.title}`)
    input.dataset.databaseEditor = "true"
    input.value = replacement ?? recordField(record, target.field)
    edit = {record, field: target.field, input, cell, saving: false, error: false}
    renderedValues.delete(cell)
    cell.replaceChildren(input)
    cell.classList.add("database-grid-editing")
    input.addEventListener("keydown", event => {
      if (!(event instanceof KeyboardEvent) || event.isComposing) return
      if ((event.metaKey || event.ctrlKey) && ["z", "y"].includes(event.key.toLowerCase())) event.stopPropagation()
      if (event.key === "Escape") {event.preventDefault(); event.stopPropagation(); cancel()}
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault()
        event.stopPropagation()
        const next = event.key === "Tab" ? nextDatabaseGridCell(records, target, event.shiftKey ? "Shift+Tab" : "Tab", fields) : target
        void commit().then(saved => {
          if (saved && !disposed) select(next, canRestoreFocus(cell))
        })
      }
    })
    if (input instanceof HTMLSelectElement) input.addEventListener("change", () => {void commit()})
    input.focus({preventScroll: true})
    if (input instanceof HTMLInputElement) {
      if (replacement === undefined) input.select()
      else input.setSelectionRange(input.value.length, input.value.length)
    }
  }
  function canRestoreFocus(cell: HTMLTableCellElement): boolean {
    // Disabling the saving input sends focus to body. A deliberate move elsewhere wins.
    return document.activeElement === document.body || cell.contains(document.activeElement)
  }
  async function commit(): Promise<boolean> {
    const current = edit
    if (!current) return true
    if (current.saving || !state.editable || state.busy || state.failed) return false
    const value = current.input.value
    if (value === recordField(current.record, current.field)) {cancel(); return true}
    const hadFocus = current.cell.contains(document.activeElement)
    current.saving = true
    current.input.disabled = true
    const saved = await options.commit(current.record, {[current.field]: value} as FileDatabaseFields)
    if (disposed || edit !== current) return false
    current.saving = false
    current.input.disabled = false
    if (saved) {
      edit = null
      current.cell.classList.remove("database-grid-editing", "database-grid-edit-error")
      const record = records.find(record => record.id === current.record.id)
      if (record) renderCell(current.cell, record, current.field)
      select({recordId: current.record.id, field: current.field}, hadFocus && canRestoreFocus(current.cell))
    } else {
      current.error = true
      if (current.input instanceof HTMLSelectElement) current.input.disabled = state.failed
      current.cell.classList.add("database-grid-edit-error")
      current.cell.querySelector(".database-grid-current")?.remove()
      const cancelEdit = document.createElement("button")
      cancelEdit.type = "button"
      cancelEdit.className = "database-grid-cancel"
      cancelEdit.textContent = "Cancel edit"
      cancelEdit.addEventListener("click", event => {
        event.stopPropagation()
        cancel()
      })
      current.cell.querySelector(".database-grid-cancel")?.remove()
      const authoritative = records.find(record => record.id === current.record.id)
      if (authoritative) {
        const latest = document.createElement("span")
        latest.className = "database-grid-current"
        latest.textContent = `Current file: ${recordField(authoritative, current.field) || "empty"} · draft retained`
        latest.append(cancelEdit)
        current.cell.append(latest)
      } else {
        current.cell.append(cancelEdit)
      }
      if (hadFocus && canRestoreFocus(current.cell)) {
        if (current.input.disabled) current.cell.focus({preventScroll: true})
        else current.input.focus({preventScroll: true})
      }
    }
    return saved
  }
  function cancel(): void {
    const current = edit
    if (!current || current.saving) return
    edit = null
    current.cell.classList.remove("database-grid-editing", "database-grid-edit-error")
    const record = records.find(record => record.id === current.record.id)
    if (record) renderCell(current.cell, record, current.field)
    else {rows.get(current.record.id)?.remove(); rows.delete(current.record.id)}
    const target = records.some(record => record.id === current.record.id) ? {recordId: current.record.id, field: current.field} : records[0] ? {recordId: records[0].id, field: current.field} : null
    if (target) select(target)
  }
  function renderCell(cell: HTMLTableCellElement, record: FileDatabaseRecord, field: DatabaseGridField): void {
    if (edit?.cell === cell) return
    const displayed = recordField(record, field)
    if (renderedValues.get(cell) === displayed && cell.firstChild) return
    renderedValues.set(cell, displayed)
    const value = document.createElement("span")
    value.textContent = recordField(record, field) || "—"
    if (field === "status") {
      value.className = "database-status-pill"
      value.dataset.status = record.status
    }
    cell.replaceChildren(value)
    if (field === "title") {
      const open = document.createElement("button")
      open.type = "button"
      open.className = "database-grid-open"
      open.setAttribute("aria-label", `Open ${record.title}`)
      open.title = "Open Markdown document"
      open.textContent = "↗"
      open.tabIndex = -1
      open.addEventListener("click", event => {
        event.stopPropagation()
        void commit().then(saved => {if (saved && !disposed) options.openRecord(record.id)})
      })
      cell.append(open)
    }
  }
  function createRow(record: FileDatabaseRecord): HTMLTableRowElement {
    const row = document.createElement("tr")
    row.setAttribute("role", "row")
    for (const field of fields) {
      const cell = document.createElement("td")
      cell.setAttribute("role", "gridcell")
      cell.dataset.field = field
      cell.dataset.recordId = record.id
      if (field === "title") cell.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter")
      cell.tabIndex = -1
      cell.setAttribute("aria-selected", "false")
      cell.addEventListener("click", event => {
        if (event.target instanceof Element && event.target.closest("input, select, button")) return
        void requestSelection({recordId: record.id, field})
      })
      cell.addEventListener("dblclick", () => startEdit({recordId: record.id, field}))
      cell.addEventListener("focus", () => {if (!edit) select({recordId: record.id, field}, false)})
      cell.addEventListener("keydown", event => {
        if (event.target !== cell || event.isComposing) return
        const target = {recordId: record.id, field}
        if (event.key === "Escape" && edit) {event.preventDefault(); cancel(); return}
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault()
          void commit().then(saved => {if (saved && !disposed) options.openRecord(record.id)})
          return
        }
        if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
          event.preventDefault()
          event.stopPropagation()
          select(nextDatabaseGridCell(records, target, event.key, fields))
        } else if (event.key === "Enter" || event.key === "F2") {
          event.preventDefault()
          event.stopPropagation()
          startEdit(target)
        } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey && field !== "status") {
          event.preventDefault()
          startEdit(target, event.key)
        }
      })
      row.append(cell)
    }
    return row
  }
  return {
    element,
    update(fresh: FileDatabaseRecord[], nextState: GridState): void {
      if (disposed) return
      const focused = document.activeElement instanceof Element && element.contains(document.activeElement)
      const focusedEditor = edit && document.activeElement === edit.input ? edit.input : null
      const selection = focusedEditor instanceof HTMLInputElement ? [focusedEditor.selectionStart, focusedEditor.selectionEnd] : null
      const nextFields = databaseFields(fresh, options.configuredFields?.())
      if (!edit && JSON.stringify(fields) !== JSON.stringify(nextFields)) {
        fields = nextFields
        header.replaceChildren(...fields.map(field => {
          const cell = document.createElement("th")
          cell.scope = "col"
          cell.setAttribute("role", "columnheader")
          cell.textContent = fieldLabel(field)
          return cell
        }))
        rows.clear()
        spacers.clear()
        body.replaceChildren()
        selectedCell = null
        if (selected && !fields.includes(selected.field)) selected.field = "title"
      }
      records = fresh
      recordPositions = new Map(records.map((record, index) => [record.id, index]))
      state = nextState
      element.setAttribute("aria-rowcount", String(records.length + 1))
      element.setAttribute("aria-colcount", String(fields.length))
      element.setAttribute("aria-busy", String(state.busy))
      if (edit && !edit.saving && edit.input instanceof HTMLSelectElement) edit.input.disabled = (state.failed && !state.busy) || !state.editable
      if (edit?.error && !state.failed && !state.busy) {
        const latest = records.find(record => record.id === edit!.record.id)
        if (latest && latest.version !== edit.record.version && !edit.cell.querySelector(".database-grid-retry")) {
          const retry = document.createElement("button")
          retry.type = "button"
          retry.className = "database-grid-retry"
          retry.textContent = "Apply retained draft"
          retry.addEventListener("click", event => {
            event.stopPropagation()
            if (!edit || state.failed || state.busy) return
            const current = records.find(record => record.id === edit!.record.id)
            if (!current) return
            edit.record = current
            retry.remove()
            void commit()
          })
          edit.cell.append(retry)
        }
      }
      if (!selected || (!recordPositions.has(selected.recordId) && edit?.record.id !== selected.recordId)) selected = records[0] ? {recordId: records[0].id, field: "title"} : null
      renderRows()
      if (selected) select(selected, focused && !edit)
      else if (selectedCell) {
        selectedCell.tabIndex = -1
        selectedCell.setAttribute("aria-selected", "false")
        selectedCell = null
      }
      if (focusedEditor && edit?.input === focusedEditor && focusedEditor.isConnected && !focusedEditor.disabled) {
        focusedEditor.focus({preventScroll: true})
        if (focusedEditor instanceof HTMLInputElement && selection && selection[0] !== null && selection[1] !== null) focusedEditor.setSelectionRange(selection[0]!, selection[1]!)
      }
    },
    finishEditing: commit,
    destroy(): void {
      if (disposed) return
      disposed = true
      if (viewportFrame) cancelAnimationFrame(viewportFrame)
      resizeObserver.disconnect()
      observedAncestors.clear()
      window.removeEventListener("scroll", scheduleViewport, true)
      window.removeEventListener("resize", scheduleViewport)
      spacers.clear()
      rows.clear()
      selectedCell = null
      edit = null
      element.remove()
    },
  }
}
