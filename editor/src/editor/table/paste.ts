import {Fragment, Slice, type Mark, type Node, type ResolvedPos} from "prosemirror-model"
import {Plugin, TextSelection, type EditorState, type Transaction} from "prosemirror-state"
import {CellSelection, cellAround, handlePaste as tablesHandlePaste} from "prosemirror-tables"
import type {EditorView} from "prosemirror-view"
import {cellPos, isCell, tableAt} from "./cells.js"

/**
 * Block content pasted or dropped into an `inline*` cell would otherwise split
 * the table (a two-paragraph slice closes the cell, row and table). Flatten it
 * to inline content joined by `<br>` breaks. Cell slices (copied cells) are
 * left for prosemirror-tables' own cell paste.
 */
export function cellSafeSlice(slice: Slice, $target: ResolvedPos): Slice {
  if (!isCell($target.parent) || isCellSlice(slice)) return slice
  let blocks = false
  slice.content.forEach((node) => { if (node.isBlock) blocks = true })
  if (!blocks) return slice
  const schema = $target.doc.type.schema
  const lineBreak = () => schema.nodes.hard_break.create({spelling: "<br>"})
  const inline: Node[] = []
  // Text with newlines (code blocks, an atom's raw source) becomes one line per break.
  const pushText = (text: string, marks: readonly Mark[]) => text.split("\n").forEach((line, index) => {
    if (index > 0) inline.push(lineBreak())
    if (line) inline.push(schema.text(line, marks))
  })
  slice.content.descendants((node) => {
    // Locked blocks (HTML, front matter, plugin fences) keep their source as plain text.
    const raw = node.isBlock && node.isAtom ? node.type.spec.leafText?.(node) : undefined
    if (!node.isTextblock && !raw) return true
    if (inline.length) inline.push(lineBreak())
    if (raw) pushText(raw, [])
    else node.forEach((child) => { if (child.isText) pushText(child.text!, child.marks); else inline.push(child) })
    return false
  })
  return new Slice(Fragment.from(inline), 0, 0)
}

/**
 * Mirrors what prosemirror-tables' paste treats as cells: unwrap a lone table
 * (or open wrappers), then rows or cells at the top.
 */
export function isCellSlice(slice: Slice): boolean {
  if (slice.size === 0) return false
  let {content, openStart, openEnd} = slice
  while (content.childCount === 1 && ((openStart > 0 && openEnd > 0) || content.child(0).type.spec.tableRole === "table")) {
    openStart -= 1
    openEnd -= 1
    content = content.child(0).content
  }
  const role = content.firstChild?.type.spec.tableRole
  return role === "row" || role === "cell" || role === "header_cell"
}

/** A one-cell clipboard is inline content when its destination is a text selection. */
function singleCellContent(slice: Slice): Fragment | null {
  let {content, openStart, openEnd} = slice
  while (content.childCount === 1) {
    const node = content.firstChild!
    const role = node.type.spec.tableRole
    if (role === "cell" || role === "header_cell") return node.content
    if (role !== "table" && role !== "row" && !(openStart > 0 && openEnd > 0)) return null
    content = node.content
    openStart -= 1
    openEnd -= 1
  }
  return null
}

function inlineCellContent(content: Fragment, $target: ResolvedPos): Slice {
  const schema = $target.doc.type.schema
  const inline: Node[] = []
  content.forEach(node => {
    if (!node.isText) {inline.push(node); return}
    // Literal YAML cells can contain physical newlines. Ordinary GFM cells
    // represent them as hard breaks so the serialized table stays on one line.
    node.text!.split(/\r?\n/u).forEach((line, index) => {
      if (index > 0) inline.push(schema.nodes.hard_break.create({spelling: "<br>"}))
      if (line) inline.push(schema.text(line, node.marks))
    })
  })
  return new Slice(Fragment.from(inline), 0, 0)
}

/** Where a paste lands: the caret, or the anchor cell of a CellSelection. */
function pasteTarget(state: EditorState): ResolvedPos {
  const selection = state.selection
  return selection instanceof CellSelection ? state.doc.resolve(selection.$anchorCell.pos + 1) : selection.$from
}

export function cellSafePaste(state: EditorState, slice: Slice): Slice {
  return cellSafeSlice(slice, pasteTarget(state))
}

type PasteView = Pick<EditorView, "state" | "dispatch">

/**
 * `handlePaste` for pastes into cells. Block content is flattened; one copied
 * cell inserts inline at a text selection. Rectangular pastes use the table
 * handler without carrying source column alignments. Returns false outside cells and
 * for inline slices, which the default paste handles.
 */
export function pasteIntoTable(view: PasteView, event: ClipboardEvent, slice: Slice): boolean {
  const state = view.state
  const $target = pasteTarget(state)
  if (!isCell($target.parent)) return false
  if (isCellSlice(slice)) {
    const content = state.selection instanceof TextSelection && state.selection.$from.sameParent(state.selection.$to)
      ? singleCellContent(slice) : null
    if (content !== null) {
      const inline = inlineCellContent(content, $target)
      if (!inline.size && state.selection.empty) return true
      view.dispatch(state.tr.replaceSelection(inline).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"))
      return true
    }
    const tablePos = $target.before(-2)
    const aligns: unknown[] = []
    state.doc.nodeAt(tablePos)!.firstChild!.forEach((cell) => { aligns.push(cell.attrs.align) })
    const dispatch = (tr: Transaction) => view.dispatch(keepAlignments(tr, tablePos, aligns))
    return tablesHandlePaste({state, dispatch} as EditorView, event, slice)
  }
  const flat = cellSafeSlice(slice, $target)
  if (state.selection instanceof CellSelection) return tablesHandlePaste(view as EditorView, event, flat)
  if (flat === slice) return false
  view.dispatch(state.tr.replaceSelection(flat).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"))
  return true
}

/** Content paste never realigns a column; columns the paste added keep the pasted alignment. */
function keepAlignments(tr: Transaction, tablePos: number, aligns: readonly unknown[]): Transaction {
  const table = tableAt(tr.doc, tablePos)
  if (!table) return tr
  for (let row = 0; row < table.map.height; row += 1) {
    for (let col = 0; col < Math.min(aligns.length, table.map.width); col += 1) {
      const pos = cellPos(table, row, col)
      if (tr.doc.nodeAt(pos)!.attrs.align !== aligns[col]) tr.setNodeAttribute(pos, "align", aligns[col])
    }
  }
  return tr
}

/**
 * Drop target as a position inside a cell's content: inside a cell, or on the
 * boundary between two cells of a row (then the start of the next cell, else
 * the end of the previous one).
 */
function cellDropPos($pos: ResolvedPos): number | null {
  const $cell = cellAround($pos)
  if ($cell && $pos.pos > $cell.pos) return $pos.pos
  if ($pos.parent.type.spec.tableRole !== "row") return null
  if (isCell($pos.nodeAfter)) return $pos.pos + 1
  if (isCell($pos.nodeBefore)) return $pos.pos - 1
  return null
}

/**
 * The drop as one transaction, selecting the dropped range like the default
 * drop; null when the default drop is safe (not a cell, or cells onto cells).
 */
export function dropIntoCell(state: EditorState, slice: Slice, pos: number, moved: boolean): Transaction | null {
  const target = cellDropPos(state.doc.resolve(pos))
  if (target == null || isCellSlice(slice)) return null
  const flat = cellSafeSlice(slice, state.doc.resolve(target))
  const tr = state.tr
  if (moved) tr.deleteSelection()
  const start = tr.mapping.map(target)
  tr.replaceRange(start, start, flat)
  return tr.setSelection(TextSelection.create(tr.doc, start, start + flat.content.size))
}

const BLOCK_TAGS = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIGCAPTION", "FIGURE",
  "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "OL", "P", "PRE", "SECTION", "UL"])

/**
 * Word, Confluence and most web pages wrap cell text in paragraphs, which an
 * `inline*` cell cannot hold: the parser would close the cell and split the
 * table. Unwrap block elements inside each pasted `td`/`th`, with a `<br>`
 * between consecutive blocks.
 */
export function flattenCellHTML(root: ParentNode): void {
  // Innermost cells first, so a nested table's cells are flattened before their host.
  const cells = Array.from(root.querySelectorAll("td, th")).reverse()
  for (const cell of cells) {
    const out: globalThis.Node[] = []
    let boundary = false
    const visit = (node: globalThis.Node) => {
      if (node.nodeType === 1 && BLOCK_TAGS.has(node.nodeName)) {
        boundary = out.length > 0
        Array.from(node.childNodes).forEach(visit)
        boundary = out.length > 0
        return
      }
      // Source indentation between blocks is not content.
      if (node.nodeType === 3 && !node.textContent?.trim() && (boundary || out.length === 0)) return
      if (boundary && node.nodeName !== "BR") out.push(cell.ownerDocument.createElement("br"))
      boundary = false
      out.push(node)
    }
    Array.from(cell.childNodes).forEach(visit)
    cell.replaceChildren(...out)
  }
}

/** Registered before `tableEditing`, so its paste handler runs first. */
export function cellPaste(): Plugin {
  return new Plugin({
    props: {
      // Not `transformPasted`: the view runs that for drops too, judged by the
      // selection instead of the drop target.
      handlePaste: (view, event, slice) => pasteIntoTable(view, event, slice),
      // Drops target the pointer position, not the selection, so check the drop cell.
      handleDrop(view, event, slice, moved) {
        const hit = view.posAtCoords({left: event.clientX, top: event.clientY})
        const tr = hit && dropIntoCell(view.state, slice, hit.pos, moved)
        if (!tr) return false
        view.dispatch(tr.scrollIntoView())
        event.preventDefault()
        return true
      },
    },
  })
}
