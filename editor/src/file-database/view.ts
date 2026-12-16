import {createVirtualBoard} from "./virtual-board.js"
import {createDatabaseGroupMenu} from "./group-menu.js"
import {createKanbanDrag} from "./kanban-drag.js"
import {createDatabaseGrid} from "./grid.js"
import {databaseFields, recordField, recordProperties, editableRecordField, type FileDatabaseApi, type FileDatabaseRecord, type FileDatabaseFields, type DatabaseChange} from "../file-database-api.js"

export type DatabasePresentation = "list" | "kanban"
export interface DatabaseViewOptions {
  api: FileDatabaseApi
  title: string
  presentation?: DatabasePresentation
  groupBy?: string
  groupOrder?: Record<string, string[]>
  onGroupingChange?: (groupBy: string, groupOrder: Record<string, string[]>) => void
  onPresentationChange?: (presentation: DatabasePresentation) => void
  openRecord: (id: string) => void
  onRefresh?: (kind: "structure" | "metadata") => void | Promise<void>
  subscribe?: (refresh: (change?: DatabaseChange) => void) => () => void
  canMutate?: () => boolean
}
export interface DatabaseView {
  element: HTMLElement
  refresh(): Promise<void>
  freeze(value: boolean): void
  refreshControls(): void
  setConfiguration(config: {view: DatabasePresentation; groupBy?: string; groupOrder?: Record<string, string[]>}): void
  settleEdits(): Promise<boolean>
  destroy(): void
}

/** Shared database surface. Files remain authoritative; failed writes require a reload. */
export function createDatabaseView(options: DatabaseViewOptions): DatabaseView {
  const element = document.createElement("section")
  element.className = "file-database-view"
  element.setAttribute("aria-label", `${options.title} database`)
  const heading = document.createElement("header")
  const title = document.createElement("h1")
  title.textContent = options.title
  const description = document.createElement("p")
  description.textContent = "Markdown files · changes stay in this workspace"
  const controls = document.createElement("div")
  controls.className = "file-database-controls"
  controls.setAttribute("role", "group")
  controls.setAttribute("aria-label", "Database view")
  const list = button("List", () => {void changePresentation("list")})
  const kanban = button("Kanban", () => {void changePresentation("kanban")})
  const reload = button("Reload database", () => void refresh(true))
  const groupMenu = createDatabaseGroupMenu({
    groupBy(field) {
      if (!canMutate() || busy || failed) return
      groupBy = field
      options.onGroupingChange?.(groupBy, groupOrder)
      render()
    },
    reorder(ordered) {
      if (!canMutate() || busy || failed || disposed) return
      groupOrder = {...groupOrder, [groupBy]: ordered}
      options.onGroupingChange?.(groupBy, groupOrder)
      render()
    },
    add: addGroup,
    prepareDelete(value) {
      const metadata = options.api.metadata
      if (!metadata || !options.api.deleteGroup || !value || ["title", "id", "filename", "path", "version", "body"].includes(groupBy) || records.some(record => !editableRecordField(record, groupBy))) return null
      const field = groupBy
      const expectedRecords = Object.fromEntries(records.map(record => [record.id, record.version]))
      return {field, count: records.filter(record => recordField(record, field) === value).length, confirm: () => deleteGroup(field, value, metadata.version, expectedRecords)}
    },
  })
  const firstRecord = button("Add first record", () => {void createRecord(groups()[0] ?? "")})
  controls.append(list, kanban, groupMenu.element, reload, firstRecord)
  const label = document.createElement("div")
  label.append(title, description)
  heading.append(label, controls)
  const notice = document.createElement("p")
  notice.setAttribute("role", "status")
  notice.className = "file-database-notice"
  const content = document.createElement("div")
  element.append(heading, notice, content)
  let presentation = options.presentation ?? "list"
  let records: FileDatabaseRecord[] = []
  let groupBy = options.groupBy ?? "status"
  let groupOrder = options.groupOrder ?? {}
  const discoveredGroups = new Map<string, Set<string>>()
  let busy = false
  let failed = false
  let generation = 0
  let cancelGroupDrag: (() => void) | null = null
  let disposed = false
  let frozen = false
  const canMutate = () => !frozen && options.canMutate?.() !== false
  let pendingRefresh = false
  let requiresReload = false
  let grid: ReturnType<typeof createDatabaseGrid> | null = null
  const columns = new Map<string, HTMLElement>()
  const cards = new Map<string, ReturnType<typeof recordCard>>()
  let boardValues: string[] = []
  let boardOptionsKey = ""
  let virtualBoard: ReturnType<typeof createVirtualBoard> | null = null
  let groupEditable = true
  const boardDrag = createKanbanDrag({
    canMutate: () => !disposed && !busy && !failed && canMutate(),
    value: record => recordField(record, groupBy),
    canMove: record => groupEditable && editableRecordField(record, groupBy),
    move: (record, value) => write(record, {[groupBy]: value}),
  })

  async function changePresentation(next: DatabasePresentation): Promise<void> {
    if (!canMutate() || next === presentation) return
    if (grid && !await grid.finishEditing()) return
    presentation = next
    options.onPresentationChange?.(next)
    render()
  }
  function recordCard(initial: FileDatabaseRecord) {
    let record = initial
    let displayed = ""
    let displayedOptions = ""
    const card = document.createElement("article")
    card.className = "file-database-card"
    card.dataset.databaseEditor = ""
    card.dataset.recordId = initial.id
    const open = button(record.title, () => options.openRecord(record.id))
    open.className = "file-database-record-title"
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    icon.setAttribute("viewBox", "0 0 24 24")
    icon.setAttribute("aria-hidden", "true")
    const outline = document.createElementNS("http://www.w3.org/2000/svg", "path")
    outline.setAttribute("d", "M14 2H5v20h14V7l-5-5Zm0 0v5h5M8 12h8M8 16h6")
    icon.append(outline)
    const name = document.createElement("span")
    open.replaceChildren(icon, name)
    const properties = document.createElement("dl")
    properties.className = "file-database-card-properties"
    const select = document.createElement("select")
    select.addEventListener("change", () => void write(record, {[groupBy]: select.value}))
    card.append(open, select)
    boardDrag.bindCard(card, () => record)
    return {
      element: card,
      update(fresh: FileDatabaseRecord, values: string[], optionsKey: string): void {
        record = fresh
        const entries = Object.entries(recordProperties(record)).filter(([field, value]) => field !== "title" && field !== groupBy && value)
        const signature = JSON.stringify([record.title, entries])
        if (signature !== displayed) {
          displayed = signature
          name.textContent = record.title
          properties.replaceChildren(...entries.map(([field, value]) => {
            const property = document.createElement("div")
            property.className = "file-database-card-property"
            property.dataset.property = field.toLowerCase()
            const term = document.createElement("dt")
            term.textContent = field
            const description = document.createElement("dd")
            description.textContent = value
            property.append(term, description)
            return property
          }))
          if (entries.length) {
            if (!properties.isConnected) card.insertBefore(properties, select)
          } else properties.remove()
        }
        select.setAttribute("aria-label", `${groupBy} for ${record.title}`)
        if (optionsKey !== displayedOptions) {
          displayedOptions = optionsKey
          select.replaceChildren(...values.map(value => {
            const option = document.createElement("option")
            option.value = value
            option.textContent = value || "No value"
            return option
          }))
        }
        select.value = recordField(record, groupBy)
        select.disabled = busy || failed || !canMutate() || !groupEditable
        card.dataset.movable = String(!busy && !failed && canMutate() && groupEditable)
      },
    }
  }
  function groups(): string[] {
    const definition = options.api.metadata?.properties[groupBy]
    if (definition?.type === "select") {
      const current = [...new Set([...definition.options, ...records.map(record => recordField(record, groupBy))])]
      const saved = Object.hasOwn(groupOrder, groupBy) ? groupOrder[groupBy] ?? [] : []
      return [...new Set([...saved.filter(value => current.includes(value)), ...definition.options.filter(value => !saved.includes(value)), ...current.filter(value => !saved.includes(value) && !definition.options.includes(value)).sort()])]
    }
    const discovered = discoveredGroups.get(groupBy) ?? new Set<string>()
    for (const option of options.api.metadata?.properties[groupBy]?.options ?? []) discovered.add(option)
    for (const record of records) discovered.add(recordField(record, groupBy))
    discoveredGroups.set(groupBy, discovered)
    const values = [...discovered]
    const saved = Object.hasOwn(groupOrder, groupBy) && Array.isArray(groupOrder[groupBy]) ? groupOrder[groupBy]! : []
    const configured = options.api.metadata?.properties[groupBy]?.options ?? []
    return [...new Set([...saved, ...configured, ...values.filter(value => !saved.includes(value) && !configured.includes(value)).sort()])]
  }
  function reorderGroup(source: string, target: string): void {
    if (disposed || !canMutate() || busy || failed || source === target) return
    const original = groups()
    const targetIndex = original.indexOf(target)
    const ordered = original.filter(value => value !== source)
    ordered.splice(targetIndex, 0, source)
    groupOrder = {...groupOrder, [groupBy]: ordered}
    options.onGroupingChange?.(groupBy, groupOrder)
    render()
  }
  function render(): void {
    const focused = document.activeElement instanceof HTMLElement && content.contains(document.activeElement) ? document.activeElement : null
    cancelGroupDrag?.()
    boardDrag.clear()
    const fields = databaseFields(records, Object.keys(options.api.metadata?.properties ?? {})).filter(field => field !== "title" && options.api.metadata?.properties[field]?.type !== "multiselect" && !records.some(record => record.arrayFields?.includes(field)))
    if ((records.length || fields.length) && !fields.includes(groupBy)) groupBy = fields[0] ?? "title"
    const values = groups()
    groupEditable = records.every(record => editableRecordField(record, groupBy))
    groupMenu.update({
      fields: fields.length ? fields : ["title"],
      groupBy,
      groups: values,
      disabled: busy || failed || !canMutate(),
      canDelete: !!options.api.deleteGroup && !!options.api.metadata?.version && !["title", "id", "filename", "path", "version", "body"].includes(groupBy) && groupEditable,
      canAdd: !busy && !failed && canMutate() && !!options.api.addGroup && !!options.api.metadata?.version && fields.includes(groupBy) && groupEditable,
    })
    firstRecord.hidden = records.length > 0 || !options.api.createRecord || (presentation === "kanban" && values.length > 0)
    firstRecord.disabled = busy || failed || !canMutate() || !options.api.metadata?.version || groupBy === "title" || !groupEditable
    list.disabled = !canMutate()
    kanban.disabled = !canMutate()
    list.setAttribute("aria-pressed", String(presentation === "list"))
    kanban.setAttribute("aria-pressed", String(presentation === "kanban"))
    reload.disabled = busy
    content.className = `file-database-${presentation}`
    if (presentation === "list") {
      if (!grid) {
        virtualBoard?.destroy()
        virtualBoard = null
        content.replaceChildren()
        columns.clear()
        cards.clear()
        grid = createDatabaseGrid({
          label: options.title,
          configuredFields: () => Object.keys(options.api.metadata?.properties ?? {}),
          readOnlyField: field => options.api.metadata?.properties[field]?.type === "multiselect",
          openRecord: options.openRecord,
          commit: write,
        })
        content.append(grid.element)
      }
      grid.update(records, {busy, failed, editable: canMutate()})
    } else {
      grid?.destroy()
      grid = null
      const grouped = new Map(values.map(value => [value, [] as FileDatabaseRecord[]]))
      const recordIds = new Set(records.map(record => record.id))
      for (const record of records) grouped.get(recordField(record, groupBy))?.push(record)
      const optionsKey = JSON.stringify(values)
      boardValues = values
      boardOptionsKey = optionsKey
      const virtual = records.length > 200
      if (!virtual) {virtualBoard?.destroy(); virtualBoard = null}
      if (virtual && !virtualBoard) virtualBoard = createVirtualBoard(content, {
        mount(record) {
          let card = cards.get(record.id)
          if (!card) {card = recordCard(record); cards.set(record.id, card)}
          card.update(record, boardValues, boardOptionsKey)
          return card.element
        },
        unmount(id) {cards.get(id)?.element.remove(); cards.delete(id)},
      })
      for (const [index, status] of values.entries()) {
        let column = columns.get(status)
        if (!column) {column = createColumn(status); columns.set(status, column)}
        const matching = grouped.get(status)!
        const heading = column.querySelector("h2")!
        heading.setAttribute("aria-label", `${status || "No value"} · ${matching.length} records; drag to reorder`)
        const count = column.querySelector(".file-database-column-count")!
        if (count.textContent !== String(matching.length)) count.textContent = String(matching.length)
        const addNew = column.querySelector<HTMLButtonElement>(".file-database-add-record")!
        addNew.disabled = busy || failed || !canMutate() || !options.api.createRecord || !options.api.metadata?.version || ["title", "id", "filename", "path", "body", "version"].includes(groupBy) || !groupEditable
        for (const [cardIndex, record] of (virtual ? [] : matching).entries()) {
          let card = cards.get(record.id)
          if (!card) {card = recordCard(record); cards.set(record.id, card)}
          card.update(record, values, optionsKey)
          const position = column.children[cardIndex + 1]
          if (position !== card.element) column.insertBefore(card.element, position ?? addNew)
        }
        const position = content.children[index]
        if (position !== column) content.insertBefore(column, position ?? null)
      }
      virtualBoard?.update(values.map(value => ({column: columns.get(value)!, records: grouped.get(value)!})))
      const recordsById = new Map(records.map(record => [record.id, record]))
      for (const [id, card] of cards) {
        const record = recordsById.get(id)
        if (virtual && record) card.update(record, values, optionsKey)
      }
      for (const [id, card] of cards) if (!recordIds.has(id)) {card.element.remove(); cards.delete(id)}
      const retainedGroups = new Set(values)
      for (const [value, column] of columns) if (!retainedGroups.has(value)) {column.remove(); columns.delete(value)}
    }
    if (focused?.isConnected && document.activeElement === document.body && !focused.matches(":disabled")) focused.focus({preventScroll: true})
    if (!records.length && !busy && !failed) notice.textContent = "No records yet. Add Markdown files to this folder."
  }
  function createColumn(status: string): HTMLElement {
    const column = document.createElement("section")
    column.className = "file-database-column"
    column.setAttribute("aria-label", status || "No value")
    boardDrag.bindColumn(column, status)
    const heading = document.createElement("h2")
    const label = document.createElement("span")
    label.className = "database-status-pill"
    label.dataset.status = status
    label.textContent = status || "No value"
    const count = document.createElement("span")
    count.className = "file-database-column-count"
    count.textContent = "0"
    heading.tabIndex = 0
    heading.title = "Drag to reorder groups; use Alt + Arrow keys to reorder with the keyboard"
    heading.addEventListener("pointerdown", event => {
      if (!canMutate() || busy || failed || event.button !== 0 || !event.isPrimary) return
      const startX = event.clientX
      const startY = event.clientY
      const pointerId = event.pointerId
      const finish = (up: PointerEvent) => {
        if (up.pointerId !== pointerId) return
        cancel()
        if (Math.hypot(up.clientX - startX, up.clientY - startY) < 6) return
        const target = document.elementFromPoint(up.clientX, up.clientY)?.closest<HTMLElement>(".file-database-column")
        if (target && content.contains(target)) reorderGroup(status, target.dataset.groupValue ?? "")
      }
      const cancel = () => {document.removeEventListener("pointerup", finish); document.removeEventListener("pointercancel", cancel); cancelGroupDrag = null}
      cancelGroupDrag?.()
      cancelGroupDrag = cancel
      document.addEventListener("pointerup", finish)
      document.addEventListener("pointercancel", cancel, {once: true})
      event.preventDefault()
      event.stopPropagation()
    })
    heading.addEventListener("keydown", event => {
      if (!event.altKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return
      event.preventDefault()
      const ordered = groups()
      const index = ordered.indexOf(status)
      const adjacent = ordered[index + (event.key === "ArrowLeft" ? -1 : 1)]
      if (adjacent !== undefined) {
        reorderGroup(status, adjacent)
      }
    })
    column.dataset.groupValue = status
    heading.append(label, count)
    const addNew = button("+ Add new", () => {void createRecord(status)})
    addNew.className = "file-database-add-record"
    addNew.setAttribute("aria-label", `Add new in ${status || "No value"}`)
    addNew.disabled = busy || failed || !canMutate() || !options.api.createRecord || !options.api.metadata?.version || ["title", "id", "filename", "path", "body", "version"].includes(groupBy) || !groupEditable
    column.append(heading, addNew)
    return column
  }
  async function refreshClassification(kind: "structure" | "metadata" = "metadata"): Promise<void> {
    try {
      await options.onRefresh?.(kind)
    } catch {
      // Sidebar refresh reports its own errors.
    }
  }
  async function refresh(explicit = false): Promise<void> {
    if (disposed || frozen) return
    if (busy) return
    requiresReload = false
    const requested = ++generation
    busy = true
    failed = true
    notice.textContent = "Loading database…"
    render()
    try {
      const fresh = await options.api.listRecords()
      if (disposed || requested !== generation) return
      records = fresh
      pruneConfiguredOrders()
      failed = false
      notice.textContent = `${records.length} records · files are authoritative`
    } catch (error) {
      if (disposed || requested !== generation) return
      requiresReload = true
      notice.textContent = `${message(error)} Reload to check the folder metadata and current files.`
      notice.setAttribute("role", "alert")
    } finally {
      if (!disposed && requested === generation) {
        busy = false
        if (!failed) notice.setAttribute("role", "status")
        render()
        if (explicit || failed) await refreshClassification()
        resumePendingRefresh()
      }
    }
  }
  async function addGroup(value: string): Promise<boolean> {
    const metadata = options.api.metadata
    if (disposed || busy || failed || !canMutate() || !metadata || !options.api.addGroup || !value) return false
    const requested = ++generation
    busy = true
    notice.textContent = "Saving group value…"
    render()
    try {
      await options.api.addGroup(groupBy, value, groups().filter(Boolean), metadata.version)
      if (disposed || requested !== generation) return false
      notice.textContent = `Added ${value}`
      return true
    } catch (error) {
      if (disposed || requested !== generation) return false
      failed = true
      requiresReload = true
      notice.setAttribute("role", "alert")
      notice.textContent = `${message(error)} Reload before adding another group.`
      return false
    } finally {
      if (!disposed && requested === generation) {
        busy = false
        render()
        resumePendingRefresh()
      }
    }
  }
  async function createRecord(value: string): Promise<void> {
    const metadata = options.api.metadata
    if (disposed || busy || failed || !canMutate() || !metadata || !options.api.createRecord) return
    const requested = ++generation
    busy = true
    let createdId: string | undefined
    notice.textContent = "Creating record…"
    render()
    try {
      const created = await options.api.createRecord(groupBy, value, metadata.version)
      if (disposed || requested !== generation) return
      records = [...records, created]
      createdId = created.id
      notice.textContent = "Created Untitled · saved locally"
      await refreshClassification("structure")
    } catch (error) {
      if (disposed || requested !== generation) return
      failed = true
      requiresReload = true
      notice.setAttribute("role", "alert")
      notice.textContent = `${message(error)} Reload to check current files before creating another record.`
    } finally {
      if (!disposed && requested === generation) {busy = false; render()}
    }
    // Opening a file settles the database first, so the create operation must be idle.
    if (createdId && !disposed && requested === generation && canMutate() && element.isConnected) options.openRecord(createdId)
    resumePendingRefresh()
  }
  function pruneConfiguredOrders(): void {
    let changed = false
    const next = {...groupOrder}
    for (const [field, ordered] of Object.entries(groupOrder)) {
      const definition = options.api.metadata?.properties[field]
      if (definition?.type !== "select") continue
      const available = new Set([...definition.options, ...records.map(record => recordField(record, field))])
      const retained = ordered.filter(value => available.has(value))
      if (retained.length !== ordered.length) {next[field] = retained; changed = true}
    }
    if (!changed) return
    groupOrder = next
    if (canMutate()) options.onGroupingChange?.(groupBy, groupOrder)
  }
  function forgetDeletedGroup(field: string, value: string): void {
    discoveredGroups.get(field)?.delete(value)
    if (!Object.hasOwn(groupOrder, field) || !groupOrder[field]?.includes(value)) return
    groupOrder = {...groupOrder, [field]: groupOrder[field]!.filter(group => group !== value)}
    if (canMutate()) options.onGroupingChange?.(groupBy, groupOrder)
  }
  async function deleteGroup(field: string, value: string, expectedVersion: string, expectedRecords: Record<string, string>): Promise<boolean> {
    if (disposed || busy || failed || !canMutate() || !options.api.deleteGroup) return false
    const requested = ++generation
    busy = true
    notice.textContent = "Deleting group value…"
    render()
    try {
      const result = await options.api.deleteGroup(field, value, expectedVersion, expectedRecords)
      if (disposed || requested !== generation) return false
      forgetDeletedGroup(field, value)
      records = await options.api.listRecords()
      if (disposed || requested !== generation) return false
      notice.textContent = `Deleted ${value} from ${result.affectedRecords} records · files kept`
      return true
    } catch (error) {
      if (disposed || requested !== generation) return false
      failed = true
      requiresReload = true
      notice.setAttribute("role", "alert")
      notice.textContent = `${message(error)} Reload to check the current metadata and files.`
      return false
    } finally {
      if (!disposed && requested === generation) {busy = false; render(); resumePendingRefresh()}
    }
  }
  async function write(record: FileDatabaseRecord, fields: FileDatabaseFields): Promise<boolean> {
    if (busy || failed || disposed || !canMutate()) return false
    const requested = ++generation
    busy = true
    notice.textContent = "Saving record…"
    render()
    try {
      const updated = await options.api.updateFields(record.id, fields, record.version)
      if (disposed || requested !== generation) return false
      records = records.map(item => item.id === updated.id ? updated : item)
      notice.textContent = `Saved ${updated.title} · ${updated.status}`
      return true
    } catch (error) {
      if (disposed || requested !== generation) return false
      failed = true
      requiresReload = true
      let reloadError = ""
      try {
        const authoritative = await options.api.listRecords()
        if (disposed || requested !== generation) return false
        records = authoritative
      } catch (readError) {
        reloadError = ` Current files could not be reloaded: ${message(readError)}`
      }
      if (disposed || requested !== generation) return false
      notice.setAttribute("role", "alert")
      notice.textContent = `${message(error)} The record update could not be confirmed.${reloadError} Reload before trying again.`
      await refreshClassification()
      return false
    } finally {
      if (!disposed && requested === generation) {
        busy = false
        render()
        resumePendingRefresh()
      }
    }
  }
  function resumePendingRefresh(): void {
    if (!pendingRefresh || disposed) return
    pendingRefresh = false
    refreshFromPeer()
  }
  function refreshFromPeer(change?: DatabaseChange): void {
    if (!disposed && change?.kind && change.kind !== "records") void refreshClassification(change.kind)
    if (change?.deletedGroup && !disposed) forgetDeletedGroup(change.deletedGroup.field, change.deletedGroup.value)
    if (disposed || frozen || requiresReload) return
    if (busy) {
      pendingRefresh = true
      return
    }
    void refresh()
  }
  const unsubscribe = options.subscribe?.(refreshFromPeer)
  render()
  return {
    element,
    refresh,
    freeze(value) {
      frozen = value
      render()
    },
    refreshControls: render,
    setConfiguration(config) {
      presentation = config.view
      groupBy = config.groupBy ?? "status"
      groupOrder = config.groupOrder ?? {}
      render()
    },
    settleEdits: () => busy ? Promise.resolve(false) : grid?.finishEditing() ?? Promise.resolve(true),
    destroy() {
      if (disposed) return
      disposed = true
      cancelGroupDrag?.()
      groupMenu.destroy()
      unsubscribe?.()
      virtualBoard?.destroy()
      boardDrag.destroy()
      grid?.destroy()
      ++generation
      element.remove()
    },
  }
}
function button(text: string, run: () => void): HTMLButtonElement {
  const element = document.createElement("button")
  element.type = "button"
  element.textContent = text
  element.addEventListener("click", run)
  return element
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
