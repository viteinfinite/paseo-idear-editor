import {Fragment, Slice, type Node, type NodeType, type ResolvedPos, type Schema} from "prosemirror-model"
import {NodeSelection, Plugin, TextSelection, type Command, type EditorState} from "prosemirror-state"
import {CellSelection} from "prosemirror-tables"
import type {EditorView} from "prosemirror-view"
import {parseMarkdown} from "../parse.js"
import {isCell, isTable} from "./cells.js"
import {structural} from "./structure.js"

/**
 * New tables have no source: every row is generated in the compact
 * `| a | b |` style with a `| --- |` delimiter and the document's line ending.
 */
export function emptyTable(schema: Schema, columns = 3, headers: readonly Node[] = []): Node {
  const {table, table_row: row, table_header: header, table_cell: cell} = schema.nodes
  const cells = (type: NodeType) => Array.from({length: columns}, (_, col) => (
    type === header && headers[col] ? header.create(null, headers[col].content) : type.create()
  ))
  return table.create(null, [row.create(null, cells(header)), row.create(null, cells(cell))])
}

/** Whether the selection touches a cell (a caret in one, or a cell selection). */
function inTable(state: EditorState): boolean {
  if (state.selection instanceof CellSelection) return true
  const {$from, $to} = state.selection
  // A selected table (block handle, Escape) is a block; an image in a cell is not.
  if (state.selection instanceof NodeSelection) return isCell($from.parent)
  return isCell($from.parent) || isCell($to.parent) || hasCellBetween(state)
}

function hasCellBetween(state: EditorState): boolean {
  let found = false
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node) => {
    if (isCell(node)) found = true
    return !found
  })
  return found
}

/**
 * Where a new block goes: in place of an empty paragraph the container can
 * replace, otherwise after the block holding the selection's end (a selected
 * block node, or the text block and its container). Null when no container
 * on the way up accepts it.
 */
function insertionRange(state: EditorState, type: NodeType): {from: number; to: number} | null {
  const selection = state.selection
  if (selection instanceof NodeSelection && selection.node.isBlock) {
    const $pos = selection.$to
    return $pos.parent.canReplaceWith($pos.index(), $pos.index(), type) ? {from: $pos.pos, to: $pos.pos} : null
  }
  const $from = selection.$from
  if (selection.empty && replaceableParagraph($from, type)) return {from: $from.before(), to: $from.after()}
  const $to = selection.$to
  for (let depth = $to.depth; depth > 0; depth -= 1) {
    const container = $to.node(depth - 1)
    const index = $to.index(depth - 1) + 1
    if (container.canReplaceWith(index, index, type)) return {from: $to.after(depth), to: $to.after(depth)}
  }
  return null
}

function replaceableParagraph($pos: ResolvedPos, type: NodeType): boolean {
  if ($pos.parent.type !== $pos.doc.type.schema.nodes.paragraph || $pos.parent.content.size > 0) return false
  const container = $pos.node(-1)
  return container.canReplaceWith($pos.index(-1), $pos.index(-1) + 1, type)
}

/**
 * Toolbar "Table": a header row and one body row of `columns` empty cells,
 * caret in the first header cell. One undo step. Declines inside tables.
 */
export function insertTable(columns = 3): Command {
  return (state, dispatch) => {
    if (inTable(state)) return false
    const table = emptyTable(state.schema, columns)
    const range = insertionRange(state, table.type)
    if (!range) return false
    if (dispatch) {
      const tr = state.tr.replaceWith(range.from, range.to, table)
      // Table, row and header cell open before the first cell's content.
      tr.setSelection(TextSelection.create(tr.doc, range.from + 3))
      dispatch(structural(tr))
    }
    return true
  }
}

/** Positions of `|` not escaped by an odd run of backslashes. */
function unescapedPipes(text: string): number[] {
  const pipes: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "|") continue
    let slashes = 0
    while (index - slashes - 1 >= 0 && text[index - slashes - 1] === "\\") slashes += 1
    if (slashes % 2 === 0) pipes.push(index)
  }
  return pipes
}

/**
 * Header cells for a typed pipe row such as `| a | b |`: both outer pipes,
 * at least one column, at least one non-empty header. The row is parsed with a generated delimiter row, so
 * escapes and inline Markdown follow GFM; null when it is no table header.
 */
export function pipeRowHeaders(text: string): Node[] | null {
  const row = text.trim()
  if (row.includes("\n")) return null
  const pipes = unescapedPipes(row)
  if (pipes.length < 2 || pipes[0] !== 0 || pipes[pipes.length - 1] !== row.length - 1) return null
  const columns = pipes.length - 1
  const table = soleTable(`${row}\n|${" --- |".repeat(columns)}`)
  const header = table?.firstChild
  if (!header || header.childCount !== columns || table.childCount !== 1) return null
  const cells: Node[] = []
  header.forEach((cell) => cells.push(cell))
  // `||` or `| |` is no header anyone meant to type.
  return cells.some((cell) => cell.content.size > 0) ? cells : null
}

/** The table a Markdown text consists of, alone; null for anything else. */
function soleTable(markdown: string): Node | null {
  const {doc} = parseMarkdown(markdown)
  const blocks: Node[] = []
  doc.forEach((node) => blocks.push(node))
  // Parse ends a document with an empty paragraph when its last block traps the caret.
  const last = blocks[blocks.length - 1]
  if (blocks.length > 1 && last.type.name === "paragraph" && last.content.size === 0) blocks.pop()
  return blocks.length === 1 && isTable(blocks[0]) ? blocks[0] : null
}

/**
 * Paragraphs a conversion replaced. Undo restores the very same node, so an
 * Enter in it right after undo splits it instead of converting it again.
 */
const convertedParagraphs = new WeakSet<Node>()

/** Paragraphs of a parsed document: they were read from the file, not typed. */
export function paragraphsOf(doc: Node): WeakSet<Node> {
  const found = new WeakSet<Node>()
  doc.descendants((node) => {
    if (node.type.name === "paragraph") found.add(node)
    return node.isBlock && !node.isTextblock
  })
  return found
}

/**
 * Enter at the end of a paragraph holding only a typed pipe row turns it into
 * a table with those headers, a delimiter row and one empty body row; the
 * caret goes to the body row's first cell. One undo step, which brings the
 * typed text back. A paragraph read from the file (`fromFile`, by node
 * identity: typing replaces the node) and a paragraph whose conversion was
 * just undone split as usual. Registered before the list keymap, so it also
 * works in a list item's later paragraphs; never in code blocks or cells.
 */
export function pipeRowToTable(fromFile: (paragraph: Node) => boolean = () => false): Command {
  return (state, dispatch) => {
    const {selection} = state
    if (!(selection instanceof TextSelection) || !selection.empty) return false
    const $pos = selection.$from
    const paragraph = $pos.parent
    if (paragraph.type !== state.schema.nodes.paragraph || $pos.parentOffset !== paragraph.content.size) return false
    if (convertedParagraphs.has(paragraph) || fromFile(paragraph)) return false
    let plain = true
    paragraph.forEach((child) => { if (!child.isText || child.marks.length > 0) plain = false })
    if (!plain || paragraph.content.size === 0) return false
    const headers = pipeRowHeaders(paragraph.textContent)
    if (!headers) return false
    const table = emptyTable(state.schema, headers.length, headers)
    const container = $pos.node(-1)
    if (!container.canReplaceWith($pos.index(-1), $pos.index(-1) + 1, table.type)) return false
    if (dispatch) {
      const from = $pos.before()
      const tr = state.tr.replaceWith(from, $pos.after(), table)
      // Past the header row, then the body row and its first cell open.
      tr.setSelection(TextSelection.create(tr.doc, from + 1 + table.child(0).nodeSize + 2))
      convertedParagraphs.add(paragraph)
      dispatch(structural(tr))
    }
    return true
  }
}

/**
 * The table a plain-text paste holds, when the whole text (blank lines at
 * either end aside) is one GFM table. The text is read with the document's
 * line ending, so the pasted rows keep their source bytes when saved.
 * Text with anything around the table pastes as text.
 */
export function gfmTableFromText(text: string, lineEnding: string): Node | null {
  const lines = text.replace(/\r\n?/gu, "\n").replace(/^(?:[ \t]*\n)+/u, "").replace(/(?:\n[ \t]*)+$/u, "")
  if (!lines.includes("|")) return null
  return soleTable(lines.split("\n").join(lineEnding))
}

type PasteView = Pick<EditorView, "state" | "dispatch">

/**
 * Plain-text GFM table paste outside tables. Skipped when the clipboard holds
 * ProseMirror's own copy (`data-pm-slice`) or an HTML table: that HTML is the
 * richer, trusted source. Only a selection within paragraphs converts: a
 * caret in an empty paragraph replaces it; otherwise the table is pasted at
 * the selection like any block. Code blocks and headings keep the text.
 */
export function pasteGfmTable(view: PasteView, clipboard: DataTransfer | null, lineEnding: string): boolean {
  const state = view.state
  if (!clipboard || inTable(state)) return false
  // Only into paragraphs: a code block, heading or selected block takes the text as is.
  const paragraph = state.schema.nodes.paragraph
  if (!(state.selection instanceof TextSelection)
    || state.selection.$from.parent.type !== paragraph || state.selection.$to.parent.type !== paragraph) return false
  const html = clipboard.getData("text/html")
  if (html && /data-pm-slice|<table[\s>]/iu.test(html)) return false
  const table = gfmTableFromText(clipboard.getData("text/plain"), lineEnding)
  if (!table) return false
  const $from = state.selection.$from
  let tr = state.tr
  if (state.selection.empty && replaceableParagraph($from, table.type)) {
    tr.replaceWith($from.before(), $from.after(), table)
    // The caret goes to the end of the last cell, as after any paste.
    tr.setSelection(TextSelection.create(tr.doc, $from.before() + table.nodeSize - 2))
  } else {
    tr = tr.replaceSelection(new Slice(Fragment.from(table), 0, 0))
  }
  view.dispatch(tr.scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"))
  return true
}

/** Registered before the cell paste plugin; it declines inside tables. */
export function gfmTablePaste(lineEnding: () => string): Plugin {
  return new Plugin({
    props: {handlePaste: (view, event) => pasteGfmTable(view, event.clipboardData, lineEnding())},
  })
}
