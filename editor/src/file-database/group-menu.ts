export interface GroupMenuState {
  fields: string[]
  groupBy: string
  groups: string[]
  disabled: boolean
  canAdd: boolean
  canDelete: boolean
}

/** The mounted popover owns its draft, keyed rows and pointer gesture. */
export function createDatabaseGroupMenu(options: {
  groupBy(field: string): void
  reorder(groups: string[]): void
  add(value: string): Promise<boolean>
  prepareDelete(value: string): {field: string; count: number; confirm(): Promise<boolean>} | null
}) {
  const element = document.createElement("div")
  element.className = "database-group-menu"
  const trigger = document.createElement("button")
  trigger.type = "button"
  trigger.textContent = "Groups"
  trigger.setAttribute("aria-haspopup", "dialog")
  trigger.setAttribute("aria-expanded", "false")
  const panel = document.createElement("div")
  panel.className = "database-group-popover"
  panel.setAttribute("role", "dialog")
  panel.setAttribute("aria-label", "Grouping and properties")
  panel.setAttribute("popover", "manual")
  panel.dataset.databaseEditor = "true"
  panel.hidden = true
  const fieldRow = document.createElement("label")
  fieldRow.className = "database-group-field"
  const fieldLabel = document.createElement("span")
  fieldLabel.textContent = "Group by"
  const fieldControl = document.createElement("span")
  fieldControl.className = "database-group-field-control"
  const select = document.createElement("select")
  select.setAttribute("aria-label", "Group by")
  fieldControl.append(select)
  fieldRow.append(fieldLabel, fieldControl)
  const sectionLabel = document.createElement("div")
  sectionLabel.className = "database-group-section-label"
  sectionLabel.textContent = "Groups"
  const rowsElement = document.createElement("div")
  rowsElement.className = "database-group-rows"
  rowsElement.setAttribute("role", "list")
  rowsElement.setAttribute("aria-label", "Group order")
  const form = document.createElement("form")
  form.className = "database-group-add"
  const plus = document.createElement("span")
  plus.textContent = "+"
  plus.setAttribute("aria-hidden", "true")
  const input = document.createElement("input")
  input.type = "text"
  input.placeholder = "Add a group"
  input.setAttribute("aria-label", "New group value")
  input.maxLength = 256
  const add = document.createElement("button")
  add.type = "submit"
  add.textContent = "Add"
  add.setAttribute("aria-label", "Add group value")
  form.append(plus, input, add)
  const confirmation = document.createElement("div")
  confirmation.className = "database-group-confirmation"
  confirmation.setAttribute("role", "alertdialog")
  confirmation.setAttribute("aria-label", "Delete group value")
  confirmation.hidden = true
  const confirmationTitle = document.createElement("strong")
  const confirmationMessage = document.createElement("p")
  const confirmationActions = document.createElement("div")
  const cancelDelete = document.createElement("button")
  cancelDelete.type = "button"
  cancelDelete.textContent = "Cancel"
  const confirmDelete = document.createElement("button")
  confirmDelete.type = "button"
  confirmDelete.className = "database-group-confirm-delete"
  confirmDelete.textContent = "Delete"
  confirmationActions.append(cancelDelete, confirmDelete)
  confirmation.append(confirmationTitle, confirmationMessage, confirmationActions)
  panel.append(fieldRow, sectionLabel, rowsElement, form, confirmation)
  element.append(trigger, panel)
  let state: GroupMenuState = {fields: [], groupBy: "", groups: [], disabled: true, canAdd: false, canDelete: false}
  const rows = new Map<string, {element: HTMLElement; handle: HTMLButtonElement; remove: HTMLButtonElement}>()
  let disposed = false
  let isOpen = false
  let drag: {value: string; handle: HTMLButtonElement; pointerId: number; x: number; y: number; offsetY: number; insertion: number; active: boolean} | null = null
  let ghost: HTMLElement | null = null
  let pendingDelete: {value: string; field: string; count: number; confirm(): Promise<boolean>} | null = null
  let deleting = false

  function position(): void {
    if (!isOpen) return
    const viewport = window.visualViewport
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const width = viewport?.width ?? window.innerWidth
    const height = viewport?.height ?? window.innerHeight
    panel.style.width = `${Math.min(300, width - 16)}px`
    panel.style.maxHeight = `${Math.max(100, height - 16)}px`
    const anchor = trigger.getBoundingClientRect()
    const bounds = panel.getBoundingClientRect()
    const below = anchor.bottom + 8
    const above = anchor.top - bounds.height - 8
    const preferredTop = below + bounds.height <= top + height - 8 ? below : above
    panel.style.left = `${Math.max(left + 8, Math.min(anchor.right - bounds.width, left + width - bounds.width - 8))}px`
    panel.style.top = `${Math.max(top + 8, Math.min(preferredTop, top + height - bounds.height - 8))}px`
  }
  function clearDrag(): void {
    const previous = drag
    drag = null
    ghost?.remove()
    ghost = null
    for (const row of rows.values()) row.element.classList.remove("database-group-dragging", "database-group-before", "database-group-after")
    if (previous?.handle.hasPointerCapture(previous.pointerId)) previous.handle.releasePointerCapture(previous.pointerId)
  }
  function close(restoreFocus = false): void {
    if (!isOpen) return
    clearDrag()
    pendingDelete = null
    showConfirmation(false)
    isOpen = false
    if (typeof panel.hidePopover === "function" && panel.matches(":popover-open")) panel.hidePopover()
    panel.hidden = true
    trigger.setAttribute("aria-expanded", "false")
    if (restoreFocus && trigger.isConnected) trigger.focus({preventScroll: true})
  }
  function open(): void {
    if (disposed || trigger.disabled) return
    isOpen = true
    panel.hidden = false
    if (typeof panel.showPopover === "function") panel.showPopover()
    trigger.setAttribute("aria-expanded", "true")
    position()
  }
  function onOutside(event: PointerEvent): void {
    if (isOpen && event.target instanceof Node && !element.contains(event.target)) close()
  }
  function onEscape(event: KeyboardEvent): void {
    if (!isOpen || event.key !== "Escape") return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }
  function commitOrder(value: string, insertion: number): void {
    const ordered = state.groups.filter(group => group !== value)
    ordered.splice(insertion, 0, value)
    if (ordered.some((group, index) => group !== state.groups[index])) options.reorder(ordered)
    rows.get(value)?.handle.focus({preventScroll: true})
  }
  function insertionFeedback(y: number): void {
    if (!drag) return
    const remaining = state.groups.filter(value => value !== drag!.value)
    let insertion = remaining.findIndex(value => {
      const bounds = rows.get(value)!.element.getBoundingClientRect()
      return y < bounds.top + bounds.height / 2
    })
    if (insertion < 0) insertion = remaining.length
    drag.insertion = insertion
    for (const row of rows.values()) row.element.classList.remove("database-group-before", "database-group-after")
    if (insertion < remaining.length) rows.get(remaining[insertion]!)?.element.classList.add("database-group-before")
    else rows.get(remaining.at(-1) ?? drag.value)?.element.classList.add("database-group-after")
  }
  function onMove(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return
    if (state.disabled || !isOpen || !drag.handle.isConnected) {clearDrag(); return}
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return
      drag.active = true
      const row = rows.get(drag.value)!.element
      const bounds = row.getBoundingClientRect()
      ghost = row.cloneNode(true) as HTMLElement
      ghost.className = "database-group-row database-group-ghost"
      ghost.setAttribute("aria-hidden", "true")
      ghost.inert = true
      ghost.style.width = `${bounds.width}px`
      ghost.style.left = `${bounds.left}px`
      panel.append(ghost)
      row.classList.add("database-group-dragging")
      try {drag.handle.setPointerCapture(event.pointerId)} catch { /* Document listeners still own this pointer. */ }
    }
    event.preventDefault()
    if (ghost) ghost.style.top = `${event.clientY - drag.offsetY}px`
    const bounds = rowsElement.getBoundingClientRect()
    if (event.clientY < bounds.top + 24) rowsElement.scrollTop -= 10
    if (event.clientY > bounds.bottom - 24) rowsElement.scrollTop += 10
    insertionFeedback(event.clientY)
  }
  function onUp(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return
    const completed = drag
    const bounds = rowsElement.getBoundingClientRect()
    const inside = event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top && event.clientY <= bounds.bottom
    clearDrag()
    if (completed.active && inside && !state.disabled && !disposed) {
      event.preventDefault()
      commitOrder(completed.value, completed.insertion)
    }
  }
  function onCancel(event: PointerEvent): void {
    if (event.pointerId === drag?.pointerId) clearDrag()
  }
  function showConfirmation(visible: boolean): void {
    for (const part of [fieldRow, sectionLabel, rowsElement, form]) part.hidden = visible
    confirmation.hidden = !visible
    position()
  }
  function requestDelete(value: string): void {
    if (state.disabled || !state.canDelete || !value) return
    const prepared = options.prepareDelete(value)
    if (!prepared) return
    clearDrag()
    pendingDelete = {value, ...prepared}
    confirmationTitle.textContent = `Delete “${value}”?`
    confirmationMessage.textContent = `Remove this value from ${prepared.field} and ${prepared.count} matching ${prepared.count === 1 ? "record" : "records"}. Files will be kept.`
    showConfirmation(true)
    cancelDelete.focus({preventScroll: true})
  }
  cancelDelete.addEventListener("click", () => {
    if (deleting) return
    const value = pendingDelete?.value
    pendingDelete = null
    showConfirmation(false)
    if (value !== undefined) rows.get(value)?.remove.focus({preventScroll: true})
  })
  confirmDelete.addEventListener("click", () => {
    const current = pendingDelete
    if (!current || deleting || state.disabled) return
    deleting = true
    cancelDelete.disabled = confirmDelete.disabled = true
    void current.confirm().then(saved => {
      if (disposed || pendingDelete !== current) return
      if (saved) {
        pendingDelete = null
        showConfirmation(false)
        if (isOpen) {
          const next = rows.values().next().value?.handle
          if (next && !next.disabled) next.focus({preventScroll: true})
          else trigger.focus({preventScroll: true})
        }
      }
    }).finally(() => {
      deleting = false
      if (!disposed) {cancelDelete.disabled = false; confirmDelete.disabled = state.disabled || !state.canDelete}
    })
  })
  function createRow(value: string): {element: HTMLElement; handle: HTMLButtonElement; remove: HTMLButtonElement} {
    const row = document.createElement("div")
    row.className = "database-group-row"
    row.dataset.groupValue = value
    row.setAttribute("role", "listitem")
    const handle = document.createElement("button")
    handle.type = "button"
    handle.className = "database-group-handle"
    handle.setAttribute("aria-label", `Reorder ${value || "No value"}`)
    handle.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown")
    handle.title = "Drag to reorder · Alt + Up / Down"
    const dots = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    dots.setAttribute("viewBox", "0 0 14 20")
    dots.setAttribute("aria-hidden", "true")
    for (const x of [4, 10]) for (const y of [4, 10, 16]) {
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle")
      dot.setAttribute("cx", String(x))
      dot.setAttribute("cy", String(y))
      dot.setAttribute("r", "1.5")
      dots.append(dot)
    }
    handle.append(dots)
    const pill = document.createElement("span")
    pill.className = "database-status-pill database-group-pill"
    pill.dataset.status = value
    const knownTones: Record<string, number> = {Draft: 0, "In review": 5, Scheduled: 1, Published: 2}
    const tone = Object.hasOwn(knownTones, value) ? knownTones[value] : [...value].reduce((hash, char) => hash + char.codePointAt(0)!, 0) % 6
    pill.dataset.tone = String(tone)
    pill.textContent = value || "No value"
    pill.title = value || "No value"
    const remove = document.createElement("button")
    remove.type = "button"
    remove.className = "database-group-delete"
    remove.textContent = "×"
    remove.setAttribute("aria-label", `Delete ${value || "No value"}`)
    remove.title = "Delete group value"
    remove.addEventListener("click", () => requestDelete(value))
    row.append(handle, pill, remove)
    handle.addEventListener("pointerdown", event => {
      if (disposed || state.disabled || event.button !== 0 || !event.isPrimary) return
      clearDrag()
      const bounds = row.getBoundingClientRect()
      drag = {value, handle, pointerId: event.pointerId, x: event.clientX, y: event.clientY, offsetY: event.clientY - bounds.top, insertion: state.groups.indexOf(value), active: false}
      handle.focus({preventScroll: true})
      event.preventDefault()
      event.stopPropagation()
    })
    handle.addEventListener("keydown", event => {
      if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key) || state.disabled) return
      event.preventDefault()
      const index = state.groups.indexOf(value)
      const next = index + (event.key === "ArrowUp" ? -1 : 1)
      if (next >= 0 && next < state.groups.length) commitOrder(value, next)
    })
    return {element: row, handle, remove}
  }

  trigger.addEventListener("click", () => {if (isOpen) close(); else open()})
  select.addEventListener("change", () => {if (!state.disabled) options.groupBy(select.value)})
  panel.addEventListener("pointerdown", event => event.stopPropagation())
  panel.addEventListener("keydown", event => event.stopPropagation())
  form.addEventListener("submit", event => {
    event.preventDefault()
    const value = input.value.trim()
    if (!value || add.disabled) return
    void options.add(value).then(saved => {
      if (disposed || !saved) return
      input.value = ""
      if (isOpen && (document.activeElement === document.body || panel.contains(document.activeElement))) input.focus({preventScroll: true})
      position()
    })
  })
  document.addEventListener("pointerdown", onOutside, true)
  document.addEventListener("keydown", onEscape, true)
  document.addEventListener("pointermove", onMove, {passive: false})
  document.addEventListener("pointerup", onUp)
  document.addEventListener("pointercancel", onCancel)
  window.addEventListener("resize", position)
  window.addEventListener("scroll", position, true)
  window.visualViewport?.addEventListener("resize", position)
  window.visualViewport?.addEventListener("scroll", position)

  return {
    element,
    close,
    update(next: GroupMenuState): void {
      if (disposed) return
      if (next.disabled || next.groupBy !== state.groupBy || next.groups.join("\0") !== state.groups.join("\0")) clearDrag()
      if (next.groupBy !== state.groupBy && pendingDelete && !deleting) {pendingDelete = null; showConfirmation(false)}
      state = next
      confirmDelete.disabled = deleting || next.disabled || !next.canDelete
      const focused = panel.contains(document.activeElement) ? document.activeElement as HTMLElement : null
      if (JSON.stringify([...select.options].map(option => option.value)) !== JSON.stringify(next.fields)) {
        select.replaceChildren(...next.fields.map(field => {
          const option = document.createElement("option")
          option.value = field
          option.textContent = field.charAt(0).toUpperCase() + field.slice(1)
          return option
        }))
      }
      select.value = next.groupBy
      select.disabled = next.disabled
      input.disabled = add.disabled = !next.canAdd
      trigger.disabled = next.disabled && !isOpen
      for (const [value, row] of rows) if (!next.groups.includes(value)) {row.element.remove(); rows.delete(value)}
      for (const [index, value] of next.groups.entries()) {
        let row = rows.get(value)
        if (!row) {row = createRow(value); rows.set(value, row)}
        row.handle.disabled = next.disabled
        row.remove.hidden = !value || !next.canDelete
        row.remove.disabled = next.disabled
        if (rowsElement.children[index] !== row.element) rowsElement.insertBefore(row.element, rowsElement.children[index] ?? null)
      }
      if (!next.groups.length) rowsElement.setAttribute("aria-label", "No groups yet")
      else rowsElement.setAttribute("aria-label", "Group order")
      if (focused?.isConnected && !(focused as HTMLButtonElement).disabled) focused.focus({preventScroll: true})
      position()
    },
    destroy(): void {
      if (disposed) return
      close()
      disposed = true
      document.removeEventListener("pointerdown", onOutside, true)
      document.removeEventListener("keydown", onEscape, true)
      document.removeEventListener("pointermove", onMove)
      document.removeEventListener("pointerup", onUp)
      document.removeEventListener("pointercancel", onCancel)
      window.removeEventListener("resize", position)
      window.removeEventListener("scroll", position, true)
      window.visualViewport?.removeEventListener("resize", position)
      window.visualViewport?.removeEventListener("scroll", position)
      element.remove()
    },
  }
}
