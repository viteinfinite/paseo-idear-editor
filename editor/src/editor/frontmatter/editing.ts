import {DOMParser, Fragment, Slice, type Node} from "prosemirror-model"
import {Plugin, PluginKey, TextSelection, type EditorState} from "prosemirror-state"
import {Decoration, DecorationSet} from "prosemirror-view"
import {CellSelection} from "prosemirror-tables"
import {cellPos, selectedCell} from "../table/cells.js"
import {addRowAt} from "../table/structure.js"
import {frontmatterError, isFrontmatter} from "./source.js"
import {sanitizePastedHTML} from "../clipboard.js"

export const frontmatterNotice = new PluginKey<string>("frontmatterNotice")

export function selectionInFrontmatter(state: EditorState): boolean {
  const cell = selectedCell(state)
  if (cell && isFrontmatter(cell.node)) return true
  let found = false
  state.doc.nodesBetween(state.selection.from, state.selection.to, node => {
    if (isFrontmatter(node)) found = true
    return !found
  })
  return found
}

function protectedFrontmatter(doc: Node): Node | null {
  const first = doc.firstChild
  return isFrontmatter(first) || (first?.type.name === "source_atom" && first.attrs.kind === "frontmatter") ? first : null
}

/** Shape rules are enforced independently of syntax: incomplete cell text is a draft. */
export function frontmatterShapeValid(previous: Node, next: Node): boolean {
  const original = protectedFrontmatter(previous)
  let metadataCount = 0
  let nested = false
  next.descendants((node, pos) => {
    if (isFrontmatter(node) || (node.type.name === "source_atom" && node.attrs.kind === "frontmatter")) {
      metadataCount += 1
      if (pos !== 0) nested = true
      return false
    }
    return true
  })
  if (!original) return metadataCount === 0
  const updated = protectedFrontmatter(next)
  if (!updated || metadataCount !== 1 || nested) return false
  if (!isFrontmatter(original)) return updated.eq(original)
  if (!isFrontmatter(updated) || updated.attrs.frontmatter !== original.attrs.frontmatter || !updated.firstChild?.eq(original.firstChild!)) return false
  let valid = true
  updated.forEach((row, _offset, index) => {
    if (row.childCount !== 2) valid = false
    row.forEach(cell => {
      if (cell.type.name !== (index === 0 ? "frontmatter_header" : "frontmatter_cell") || cell.attrs.align || cell.attrs.colspan !== 1 || cell.attrs.rowspan !== 1) valid = false
      cell.forEach(text => {if (!text.isText || text.marks.length) valid = false})
    })
  })
  return valid
}

export function frontmatterEditing(): Plugin {
  return new Plugin<string>({
    key: frontmatterNotice,
    state: {init: () => "", apply: (tr, previous) => tr.getMeta(frontmatterNotice) ?? (tr.docChanged ? "" : previous)},
    filterTransaction: (tr, state) => !tr.docChanged || frontmatterShapeValid(state.doc, tr.doc),
    appendTransaction(_transactions, _old, state) {
      if (state.storedMarks?.length && selectionInFrontmatter(state)) return state.tr.setStoredMarks([])
      return null
    },
    props: {
      decorations(state) {
        const table = state.doc.firstChild
        if (!isFrontmatter(table)) return DecorationSet.empty
        const header = table!.firstChild!
        return DecorationSet.create(state.doc, [Decoration.node(1, 1 + header.nodeSize, {contenteditable: "false", "aria-readonly": "true"})])
      },
      handleKeyDown(view, event) {
        const cell = selectedCell(view.state)
        if (!cell || !isFrontmatter(cell.node) || event.isComposing) return false
        // Let the shared table command clear the editable part of a rectangle,
        // even when its head happens to be in the fixed metadata header.
        if (["Backspace", "Delete"].includes(event.key) && view.state.selection instanceof CellSelection) return false
        if ((event.metaKey || event.ctrlKey) && ["b", "i", "`"].includes(event.key.toLowerCase())) return true
        if (event.key === "Enter" && event.shiftKey && !event.metaKey && !event.ctrlKey) {
          if (cell.row !== 0 && !(view.state.selection instanceof CellSelection)) {
            view.dispatch(view.state.tr.insertText("\n"))
          }
          return true
        }
        if (!event.shiftKey && event.key === "ArrowUp" && cell.row <= 1) {
          if (!view.state.selection.empty || view.state.selection.$head.parentOffset > 0) return false
          return true
        }
        if (event.key === "Enter" && event.shiftKey && (event.metaKey || event.ctrlKey)) return true
        if (cell.row === 0) {
          if (event.key === "Tab" || event.key === "Enter" || event.key === "ArrowDown") {
            if (cell.node.childCount === 1) addRowAt(cell.pos, 1)(view.state, view.dispatch)
            else view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, cellPos(cell, 1, 0) + 1)))
          }
          return !(event.metaKey || event.ctrlKey) && !["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)
        }
        return false
      },
      handlePaste(view, event, slice) {
        if (!selectionInFrontmatter(view.state)) return false
        const selection = view.state.selection
        if (selection instanceof CellSelection) {
          let cells = slice
          // Code cells correctly prefer literal text for caret paste. A cell
          // selection still needs HTML's rectangular shape before clipping it.
          const html = event.clipboardData?.getData("text/html")
          if (html) {
            const template = document.createElement("template")
            template.innerHTML = sanitizePastedHTML(html, document)
            const parsed = DOMParser.fromSchema(view.state.schema).parseSlice(template.content)
            if (copiedCells(parsed)) cells = parsed
          }
          if (copiedCells(cells)) return pasteCells(view.state, view.dispatch, cells)
        }
        const plain = event.clipboardData?.getData("text/plain") ?? slice.content.textBetween(0, slice.content.size, "\n", "\n")
        view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.from(plain ? view.state.schema.text(plain) : null), 0, 0))
          .setMeta("paste", true).setMeta("uiEvent", "paste").scrollIntoView())
        return true
      },
      handleDrop(view, event, slice) {
        const hit = view.posAtCoords({left: event.clientX, top: event.clientY})
        if (!hit) return false
        const $target = view.state.doc.resolve(hit.pos)
        let metadata = false
        for (let depth = $target.depth; depth > 0; depth -= 1) if (isFrontmatter($target.node(depth))) metadata = true
        if (!metadata) return false
        const text = event.dataTransfer?.getData("text/plain") ?? slice.content.textBetween(0, slice.content.size, "\n", "\n")
        view.dispatch(view.state.tr.insertText(text, hit.pos).scrollIntoView())
        return true
      },
    },
    view: view => {
      const listeners = new AbortController()
      const update = () => {
        const grid = view.dom.querySelector<HTMLElement>(".frontmatter-grid")
        grid?.classList.toggle("frontmatter-editing", view.hasFocus() && selectionInFrontmatter(view.state))
        const notice = grid?.querySelector<HTMLElement>(".frontmatter-operation-notice")
        if (notice) notice.textContent = frontmatterNotice.getState(view.state) ?? ""
      }
      // The shared contenteditable owns focus, so :focus-within on the grid
      // cannot tell whether the current ProseMirror selection edits metadata.
      const afterFocusChange = () => queueMicrotask(update)
      view.dom.addEventListener("focus", afterFocusChange, {signal: listeners.signal})
      view.dom.addEventListener("blur", afterFocusChange, {signal: listeners.signal})
      update()
      return {update, destroy: () => listeners.abort()}
    },
  })
}

function copiedCells(slice: Slice): boolean {
  let content = slice.content
  while (content.childCount === 1 && content.firstChild?.type.spec.tableRole === "table") content = content.firstChild.content
  return ["row", "cell", "header_cell"].includes(content.firstChild?.type.spec.tableRole ?? "")
}

/** Literal rectangular paste is clipped to the fixed grid, never grows columns/rows. */
function pasteCells(state: EditorState, dispatch: (tr: import("prosemirror-state").Transaction) => void, slice: Slice): boolean {
  const selected = state.selection as CellSelection
  const cell = selectedCell(state)!
  let content = slice.content
  while (content.childCount === 1 && content.firstChild?.type.spec.tableRole === "table") content = content.firstChild.content
  const rows = content.firstChild?.type.spec.tableRole === "row" ? content.content.map(row => row.content.content) : [content.content]
  const rect = cell.map.rectBetween(selected.$anchorCell.pos - cell.pos - 1, selected.$headCell.pos - cell.pos - 1)
  const replacements: {pos: number; text: string}[] = []
  rows.forEach((row, y) => row.forEach((source, x) => {
    const targetRow = rect.top + y
    const targetCol = rect.left + x
    if (targetRow < 1 || targetRow >= cell.map.height || targetCol >= 2) return
    replacements.push({pos: cellPos(cell, targetRow, targetCol), text: source.textBetween(0, source.content.size, "\n", "\n")})
  }))
  const tr = state.tr
  for (const {pos, text} of replacements.sort((left, right) => right.pos - left.pos)) {
    const target = tr.doc.nodeAt(pos)!
    tr.replaceWith(pos + 1, pos + target.nodeSize - 1, text ? state.schema.text(text) : [])
  }
  dispatch(tr.scrollIntoView())
  return true
}

export function validFrontmatterStructure(table: Node, state: EditorState, dispatch?: (tr: import("prosemirror-state").Transaction) => void): boolean {
  if (!isFrontmatter(table)) return true
  const error = frontmatterError(table)
  if (!error) return true
  dispatch?.(state.tr.setMeta(frontmatterNotice, `Cannot change properties: ${error}`))
  return false
}
