import {singleSourceEdit} from "../collaborative-markdown-document.js"
import type {Command} from "prosemirror-state"
import {activeBlockType, linkTarget, markActive, markAllowed, selectionInTableCell, validateLinkHref, type BlockTypeName} from "../editor/commands.js"
import type {MarkdownSurface} from "../editor/surface.js"
import {mountToolbarIcons, type ToolbarIconName} from "../toolbar-icons.js"
import type {PaseoDocument} from "./document.js"

function button(action: string, label: string, icon: ToolbarIconName): string {
  return `<button type="button" data-action="${action}" title="${label}" aria-label="${label}"><span data-toolbar-icon="${icon}"></span></button>`
}

const formats = [["strong", "Bold", "bold"], ["em", "Italic", "italic"], ["strikethrough", "Strikethrough", "strikethrough"], ["code", "Inline code", "code"], ["link", "Link", "link"]] as const
const blockTypes = [["paragraph", "Paragraph"], ["h1", "Heading 1"], ["h2", "Heading 2"], ["h3", "Heading 3"], ["bullet-list", "Bullet list"], ["numbered-list", "Numbered list"], ["checklist", "Checklist"], ["table", "Table"]]

interface Actions {
  canFormat(): boolean
  history(redo: boolean): void
  save(): void
  editSource(source: string): void
}

/** Where document-only actions live outside the formatting row. */
interface Chrome {
  menu: HTMLElement
  drawerHost: HTMLElement
}

function menuButton(label: string, icon: ToolbarIconName) {
  const item = document.createElement("button")
  item.type = "button"
  item.innerHTML = `<span data-toolbar-icon="${icon}"></span>`
  item.append(label)
  mountToolbarIcons(item)
  return item
}

export function mountDocumentToolbar(root: HTMLElement, surface: MarkdownSurface, room: PaseoDocument, chrome: Chrome, actions: Actions) {
  root.innerHTML = `<div class="format-toolbar" role="toolbar" aria-label="Text formatting"><div class="format-controls">
    <span class="block-type-field"><span data-toolbar-icon="block-type"></span><select aria-label="Block type" title="Block type"><option value="" disabled>Mixed blocks</option>
    ${blockTypes.map(([value, name]) => `<option value="${value}">${name}</option>`).join("")}</select><span data-toolbar-icon="chevron-down"></span></span>
    <span class="toolbar-divider"></span>${formats.map(([action, label, icon]) => button(action, label, icon)).join("")}
    ${button("table", "Insert table", "table")}<span class="toolbar-divider"></span>${button("undo", "Undo", "undo")}${button("redo", "Redo", "redo")}${button("blocks", "Block actions", "more")}</div></div>
    <div class="block-actions-menu" role="dialog" aria-label="Block actions" hidden><span>Current block</span><button type="button" data-block-action="up">Move up</button><button type="button" data-block-action="down">Move down</button><button type="button" data-block-action="delete">Delete</button></div>
    <div class="link-popover" role="dialog" aria-label="Edit link" hidden><label>Link URL<input type="text" inputmode="url" autocomplete="off" placeholder="https://example.com"></label>
    <div><button type="button" class="link-apply" data-action="apply">Apply</button><button type="button" data-action="remove">Remove</button><button type="button" data-action="cancel">Cancel</button></div></div>`
  mountToolbarIcons(root)
  const control = (name: string) => root.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!
  const blockType = root.querySelector("select")!
  const menu = root.querySelector<HTMLElement>(".block-actions-menu")!
  // Not a <form>: the sandboxed frame lacks allow-forms, so submit events never fire.
  const form = root.querySelector<HTMLElement>(".link-popover")!
  const url = form.querySelector("input")!
  const blocks = surface.blocks
  const {view} = surface
  const sourceButton = menuButton("View source", "code")
  const saveButton = menuButton("Save now", "save")
  chrome.menu.append(sourceButton, saveButton)
  const drawer = document.createElement("aside")
  drawer.className = "source-drawer paseo-source"
  drawer.setAttribute("aria-label", "Markdown source inspector")
  drawer.innerHTML = `<div class="source-heading"><h2>Markdown source</h2><div class="source-heading-actions"><button type="button" class="source-save-document">Save</button><button type="button" aria-label="Close source inspector">×</button></div></div><textarea aria-label="Markdown source" spellcheck="false"></textarea>`
  chrome.drawerHost.append(drawer)
  const source = drawer.querySelector("textarea")!
  let composing = false
  let linkRevision = -1
  let blockIds: string[] = []
  function setSourceOpen(open: boolean) {
    drawer.hidden = !open
    sourceButton.setAttribute("aria-pressed", String(open))
    if (open) {source.value = room.source; source.focus()}
    else surface.focus()
  }
  drawer.hidden = true
  sourceButton.setAttribute("aria-pressed", "false")
  sourceButton.onclick = () => setSourceOpen(drawer.hidden)
  drawer.querySelector<HTMLButtonElement>('[aria-label="Close source inspector"]')!.onclick = () => setSourceOpen(false)
  drawer.querySelector<HTMLButtonElement>(".source-save-document")!.onclick = actions.save
  source.oninput = () => {
    const raw = room.source
    const edit = singleSourceEdit(raw.replace(/\r\n?/g, "\n"), source.value)
    if (!edit) return
    // Offset translation preserves untouched bytes even in mixed-ending files.
    const rawOffset = (offset: number) => {
      let i = 0
      for (let n = 0; n < offset; n++, i++) if (raw.startsWith("\r\n", i)) i++
      return i
    }
    const ending = raw.match(/\r\n|\r|\n/)?.[0] ?? "\n"
    actions.editSource(raw.slice(0, rawOffset(edit.start)) + edit.insert.replace(/\n/g, ending) + raw.slice(rawOffset(edit.end)))
  }
  source.addEventListener("compositionstart", () => {composing = true})
  source.addEventListener("compositionend", () => {composing = false})
  source.onkeydown = event => {
    if (event.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return
    const key = event.key.toLowerCase()
    if (key !== "z" && key !== "y") return
    event.preventDefault()
    actions.history(key === "y" || event.shiftKey)
  }
  source.addEventListener("beforeinput", event => {
    if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return
    event.preventDefault()
    actions.history(event.inputType === "historyRedo")
  })
  function closeMenus() {
    menu.hidden = true
    form.hidden = true
    control("blocks").setAttribute("aria-expanded", "false")
  }
  control("blocks").setAttribute("aria-haspopup", "dialog")
  control("blocks").setAttribute("aria-expanded", "false")
  const outside = (event: PointerEvent) => {if (!root.contains(event.target as Node)) closeMenus()}
  document.addEventListener("pointerdown", outside)
  function targets() {
    const group = blocks.selectedTargets()
    if (group.length) return group
    const caret = blocks.selected()
    return caret?.actionable ? [caret] : []
  }
  function destination(direction: "up" | "down") {
    return blockIds.length > 1 ? blocks.adjacentGroup(blockIds, direction) : blocks.adjacent(blockIds[0], direction)
  }
  function refresh() {
    const {state} = view
    const canFormat = actions.canFormat()
    if (!canFormat) closeMenus()
    for (const [name] of formats) {
      const type = state.schema.marks[name]
      const active = markActive(state, type)
      const item = control(name)
      item.disabled = !canFormat || !markAllowed(state, type) || (name === "link" && state.selection.empty && !linkTarget(state).mark)
      item.setAttribute("aria-pressed", String(active))
      item.classList.toggle("active", active)
    }
    const inCell = selectionInTableCell(state)
    blockType.disabled = !canFormat || !state.selection.$from.parent.isTextblock || state.selection.$from.parent.type.name === "code_block" || inCell
    blockType.value = inCell ? "" : activeBlockType(state) ?? ""
    control("table").disabled = !canFormat || !surface.tableCommand()(state)
    blockType.querySelector<HTMLOptionElement>('[value="table"]')!.disabled = control("table").disabled
    control("undo").disabled = !room.canUndo
    control("redo").disabled = !room.canRedo
    saveButton.disabled = root.inert || !room.dirty
    const selected = targets()
    control("blocks").disabled = !canFormat || !selected.length
    if (!form.hidden && linkRevision !== surface.revision) form.hidden = true
    if (!menu.hidden && !blockIds.every(id => selected.some(item => item.id === id))) closeMenus()
  }
  function updateSource() {
    if (!drawer.hidden && source.value !== room.source && !composing) {
      // Textareas normalize CRLF to LF. Preserve the selection across peer projections.
      const text = room.source.replace(/\r\n?/g, "\n")
      const before = source.value
      if (before !== text) {
        const edit = singleSourceEdit(before, text)!
        const map = (pos: number) => pos <= edit.start ? pos : pos >= edit.end ? pos + edit.insert.length - (edit.end - edit.start) : edit.start + edit.insert.length
        const start = map(source.selectionStart), end = map(source.selectionEnd), direction = source.selectionDirection
        source.value = text
        source.setSelectionRange(start, end, direction)
      }
    }
  }
  function run(command: Command) {
    command(view.state, view.dispatch, view)
    surface.focus()
    refresh()
  }
  blockType.onchange = () => run(blockType.value === "table" ? surface.tableCommand() : surface.blockCommand(blockType.value as BlockTypeName))
  for (const [name] of formats) {
    if (name !== "link") control(name).onclick = () => run(surface.markCommand(name))
  }
  control("table").onclick = () => run(surface.tableCommand())
  for (const name of ["undo", "redo"]) control(name).onclick = () => {actions.history(name === "redo"); surface.focus()}
  saveButton.onclick = actions.save
  const keepSelection = (event: Event) => {if ((event.target as Element).closest(".format-toolbar button")) event.preventDefault()}
  root.onpointerdown = keepSelection
  root.onmousedown = keepSelection
  control("blocks").onclick = () => {
    const open = menu.hidden
    closeMenus()
    if (!open) return
    const selected = targets()
    blockIds = selected.map(target => target.id)
    if (!blockIds.length) return
    menu.hidden = false
    control("blocks").setAttribute("aria-expanded", "true")
    menu.querySelector("span")!.textContent = blockIds.length > 1 ? `${blockIds.length} selected blocks` : selected[0].kind === "item" ? "Current list item" : "Current block"
    for (const item of menu.querySelectorAll("button")) {
      const action = item.dataset.blockAction
      if (action === "delete") item.disabled = blockIds.length !== 1 || !blocks.canDelete(blockIds[0])
      else {
        const dest = destination(action as "up" | "down")
        item.disabled = !dest || !(blockIds.length > 1 ? blocks.canMoveGroup(blockIds, dest) : blocks.canMove(blockIds[0], dest))
      }
    }
    menu.querySelector<HTMLButtonElement>("button:enabled")?.focus()
  }
  menu.onclick = event => {
    const action = (event.target as HTMLElement).closest("button")?.dataset.blockAction
    if (!action) return
    if (action === "delete" && blockIds.length === 1) blocks.delete(blockIds[0])
    else if (action === "up" || action === "down") {
      const dest = destination(action)
      if (dest && blockIds.length > 1) blocks.moveGroup(blockIds, dest)
      else if (dest) blocks.move(blockIds[0], dest)
    }
    closeMenus()
    surface.refreshBlockSelection()
    surface.focus()
    refresh()
  }
  let link = linkTarget(view.state)
  function editLink() {
    if (control("link").disabled) return
    closeMenus()
    link = linkTarget(view.state)
    linkRevision = surface.revision
    url.value = link.mark?.attrs.href ?? ""
    url.setCustomValidity("")
    control("remove").hidden = !link.mark
    form.hidden = false
    url.focus()
    url.select()
  }
  control("link").onclick = editLink
  function applyLink(href: string | null) {
    if (linkRevision !== surface.revision) {closeMenus(); return}
    const {state} = view
    const type = state.schema.marks.link
    const tr = state.tr.removeMark(link.from, link.to, type)
    if (href !== null) {
      try {tr.addMark(link.from, link.to, type.create({href: validateLinkHref(href), title: link.mark?.attrs.title ?? null}))}
      catch (error) {url.setCustomValidity((error as Error).message); url.reportValidity(); return}
    }
    view.dispatch(tr.scrollIntoView())
    closeMenus()
    surface.focus()
    refresh()
  }
  url.oninput = () => url.setCustomValidity("")
  control("apply").onclick = () => applyLink(url.value)
  url.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {event.preventDefault(); applyLink(url.value)}
  }
  control("remove").onclick = () => applyLink(null)
  control("cancel").onclick = () => {closeMenus(); surface.focus()}
  root.onkeydown = event => {
    if (event.key === "Escape") {closeMenus(); surface.focus()}
  }
  refresh()
  return {refresh, updateSource, editLink, get composing() {return composing}, setInert(value: boolean) {root.inert = value; drawer.inert = value; sourceButton.disabled = value; saveButton.disabled = value || !room.dirty},
    destroy() {
      document.removeEventListener("pointerdown", outside)
      root.onmousedown = root.onpointerdown = root.onkeydown = null
      sourceButton.remove()
      saveButton.remove()
      drawer.remove()
      root.replaceChildren()
    }}
}
