import assert from "node:assert/strict"
import test from "node:test"
import {history, undo} from "prosemirror-history"
import {keymap} from "prosemirror-keymap"
import {EditorState, NodeSelection, TextSelection, type Command, type Plugin, type Transaction} from "prosemirror-state"
import {tableEditing} from "prosemirror-tables"
import type {EditorView} from "prosemirror-view"
import {listKeymap} from "../src/editor/commands.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {serialize} from "../src/editor/serialize.js"
import {trailingParagraphPlugin} from "../src/editor/trailing-paragraph.js"
import {caretInCell, cellPos, tableAt} from "../src/editor/table/cells.js"
import {gfmTableFromText, insertTable, paragraphsOf, pasteGfmTable, pipeRowHeaders, pipeRowToTable} from "../src/editor/table/insert.js"
import {tableKeymap} from "../src/editor/table/keymap.js"
import {structuralHistoryBoundary} from "../src/editor/table/structure.js"

const plugins = (fromFile: WeakSet<import("prosemirror-model").Node> = new WeakSet()): Plugin[] => [history(),
  trailingParagraphPlugin(), structuralHistoryBoundary(), tableKeymap(),
  keymap({"Enter": pipeRowToTable((paragraph) => fromFile.has(paragraph))}), listKeymap(schema.nodes.list_item), tableEditing({allowTableNodeSelection: true})]

function open(source: string) {
  const parsed = parseMarkdown(source)
  const state = EditorState.create({schema, doc: parsed.doc, plugins: plugins(paragraphsOf(parsed.doc))})
  return {state, source: (next: EditorState) => serialize(next.doc, parsed.sourceOf, parsed.profile).source}
}

/** Caret at the end of the first text block whose text is `text`. */
function caretAtEnd(state: EditorState, text: string): EditorState {
  let pos = -1
  state.doc.descendants((node, at) => {
    if (pos < 0 && node.isTextblock && node.textContent === text) pos = at + node.nodeSize - 1
    return pos < 0
  })
  assert.ok(pos >= 0, `no text block "${text}"`)
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)))
}

/** A fresh empty paragraph after the first block, holding the caret (as Enter makes one). */
function emptyParagraphAfterFirst(state: EditorState): EditorState {
  const pos = state.doc.child(0).nodeSize
  const tr = state.tr.insert(pos, schema.nodes.paragraph.create())
  return state.apply(tr.setSelection(TextSelection.create(tr.doc, pos + 1)))
}

/** Retypes the first text block whose text is `text`, caret at its end: a typed, not a file, paragraph. */
function retype(state: EditorState, text: string): EditorState {
  const at = caretAtEnd(state, text)
  const $end = at.selection.$from
  const tr = at.tr.insertText(text, $end.start(), $end.end())
  return at.apply(tr.setSelection(TextSelection.create(tr.doc, $end.start() + text.length)))
}

function run(state: EditorState, command: Command): EditorState | null {
  let next: EditorState | null = null
  const handled = command(state, (tr) => { next = state.applyTransaction(tr).state })
  return handled ? next ?? state : null
}

function type(state: EditorState, text: string): EditorState {
  return state.apply(state.tr.insertText(text))
}

/** Dispatches Enter through the keymap plugins in order, as the view does; the base keymap is left out. */
function enter(state: EditorState): EditorState | null {
  const view = {state, dispatch: (tr: Transaction) => { view.state = view.state.applyTransaction(tr).state }}
  const event = {key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, preventDefault() {}}
  const handled = state.plugins.some((plugin) => plugin.props.handleKeyDown?.call(plugin, view as unknown as EditorView, event as unknown as KeyboardEvent))
  return handled ? view.state : null
}

function cellOfCaret(state: EditorState): {row: number; col: number} | null {
  const $head = state.selection.$head
  if ($head.parent.type.spec.tableRole !== "cell" && $head.parent.type.spec.tableRole !== "header_cell") return null
  return {row: $head.index($head.depth - 2), col: $head.index($head.depth - 1)}
}

test("toolbar insert replaces an empty paragraph with a compact 3-column table, caret in the first header", () => {
  const doc = open("before\n\nafter\n")
  let state = emptyParagraphAfterFirst(doc.state)
  assert.equal(state.selection.$from.parent.content.size, 0)
  state = run(state, insertTable())!
  assert.equal(state.doc.child(1).type.name, "table")
  assert.deepEqual(cellOfCaret(state), {row: 0, col: 0})
  state = type(state, "Name")
  assert.equal(doc.source(state), "before\n\n| Name |  |  |\n| --- | --- | --- |\n|  |  |  |\n\nafter\n")
})

test("toolbar insert goes after the current block, inside quotes and list items too, with the document's line ending", () => {
  const top = open("para\r\n")
  let state = run(caretAtEnd(top.state, "para"), insertTable())!
  assert.equal(top.source(state), "para\r\n\r\n|  |  |  |\r\n| --- | --- | --- |\r\n|  |  |  |\r\n")

  const quote = open("> quoted\n")
  state = run(caretAtEnd(quote.state, "quoted"), insertTable())!
  assert.equal(quote.source(type(state, "a")), "> quoted\n>\n> | a |  |  |\n> | --- | --- | --- |\n> |  |  |  |\n")

  const list = open("- item\n")
  state = run(caretAtEnd(list.state, "item"), insertTable())!
  assert.equal(list.source(type(state, "a")), "- item\n\n  | a |  |  |\n  | --- | --- | --- |\n  |  |  |  |\n")
})

test("toolbar insert is one undo step and declines inside a table", () => {
  const doc = open("para\n")
  let state = type(caretAtEnd(doc.state, "para"), "!")
  state = run(state, insertTable())!
  state = run(state, undo)!
  assert.equal(doc.source(state), "para!\n")

  const table = open("| a |\n| --- |\n")
  const inCell = table.state.apply(table.state.tr.setSelection(caretInCell(table.state.doc, cellPos(tableAt(table.state.doc, 0)!, 0, 0))))
  assert.equal(insertTable()(inCell), false)
  const selected = table.state.apply(table.state.tr.setSelection(NodeSelection.create(table.state.doc, 0)))
  assert.ok(insertTable()(selected), "a selected table gets a table after it")
})

test("pipe row headers: columns, escaped pipes and surrounding spaces", () => {
  const texts = (text: string) => pipeRowHeaders(text)?.map((cell) => cell.textContent) ?? null
  assert.deepEqual(texts("| a | b |"), ["a", "b"])
  assert.deepEqual(texts("|a|"), ["a"])
  assert.deepEqual(texts("| a | |"), ["a", ""])
  assert.equal(pipeRowHeaders("||"), null)
  assert.deepEqual(texts("  | a \\| b |  c |  "), ["a | b", "c"])
  assert.deepEqual(texts("| **bold** | `x` |")?.length, 2)
  assert.equal(pipeRowHeaders("| a | b"), null)
  assert.equal(pipeRowHeaders("a | b |"), null)
  assert.equal(pipeRowHeaders("| a \\|"), null)
  assert.equal(pipeRowHeaders("|"), null)
  assert.equal(pipeRowHeaders("plain text"), null)
})

test("Enter after a typed pipe row makes a table, caret in the first body cell; undo brings the text back", () => {
  const doc = open("intro\n\nafter\n")
  let state = emptyParagraphAfterFirst(doc.state)
  state = type(state, "| Name | Role \\| team |")
  state = enter(state)!
  assert.equal(state.doc.child(1).type.name, "table")
  assert.deepEqual(cellOfCaret(state), {row: 1, col: 0})
  state = type(state, "Ada")
  assert.equal(doc.source(state), "intro\n\n| Name | Role \\| team |\n| --- | --- |\n| Ada |  |\n\nafter\n")
  state = run(run(state, undo)!, undo)!
  // The paragraph holds a literal backslash, which it writes escaped.
  assert.equal(doc.source(state), "intro\n\n| Name | Role \\\\| team |\n\nafter\n")
})

test("Enter after a pipe row works in a quote and in a list item's later paragraph", () => {
  const quote = open("> | a |\n")
  let state = enter(retype(quote.state, "| a |"))!
  assert.equal(quote.source(state), "> | a |\n> | --- |\n> |  |\n")

  const list = open("- item\n\n  | a | b |\n")
  state = enter(retype(list.state, "| a | b |"))!
  assert.equal(list.source(state), "- item\n\n  | a | b |\n  | --- | --- |\n  |  |  |\n")
})

test("Enter after a pipe row does nothing special elsewhere", () => {
  const notTable = (source: string, text: string, message: string) => {
    const doc = open(source)
    const state = enter(retype(doc.state, text))
    let tables = 0
    state?.doc.descendants((node) => { if (node.type.name === "table") tables += 1 })
    assert.equal(tables, doc.state.doc.childCount && source.includes("| --- |") ? 1 : 0, message)
  }
  notTable("```\n| a |\n```\n", "| a |", "code block")
  notTable("first\n| a |\n", "first\n| a |", "multi-line paragraph")
  notTable("- | a |\n", "| a |", "a list item's first paragraph")
  notTable("| a |\n| --- |\n| b |\n", "b", "a cell")

  // The caret in the middle of the row splits the paragraph as usual.
  const doc = open("| a | b |\n")
  const typed = retype(doc.state, "| a | b |")
  const mid = typed.apply(typed.tr.setSelection(TextSelection.create(typed.doc, 3)))
  assert.equal(pipeRowToTable()(mid), false)
  // Marked text is not a typed row.
  const bold = typed.apply(typed.tr.addMark(1, 4, schema.marks.strong.create({marker: "**"})))
  assert.equal(pipeRowToTable()(caretAtEnd(bold, "| a | b |")), false)
  // No header text: `||` and `| |` stay paragraphs.
  assert.equal(pipeRowToTable()(retype(open("||\n").state, "||")), false)
  assert.equal(pipeRowToTable()(retype(open("| |\n").state, "| |")), false)
})

test("a pipe-row paragraph read from the file splits on Enter", () => {
  const doc = open("| Note: see below |\n")
  const state = enter(caretAtEnd(doc.state, "| Note: see below |"))
  assert.equal(state, null, "left to the base keymap's split")
  assert.equal(pipeRowToTable()(retype(doc.state, "| Note: see below |")), true, "the same text typed converts")
})

test("Enter right after undoing a conversion splits the paragraph", () => {
  const doc = open("intro\n\nafter\n")
  let state = type(emptyParagraphAfterFirst(doc.state), "| grep x |")
  state = enter(state)!
  assert.equal(state.doc.child(1).type.name, "table")
  state = run(state, undo)!
  assert.equal(state.doc.child(1).textContent, "| grep x |")
  assert.equal(enter(state), null, "left to the base keymap's split")
  // Editing the row again makes it a typed row once more.
  const edited = type(state, " |")
  assert.equal(edited.doc.child(1).textContent, "| grep x | |")
  assert.equal(enter(edited)?.doc.child(1).type.name, "table")
})

test("GFM table text is detected only when the whole text is one table", () => {
  const table = gfmTableFromText("\n| a | b |\n|:--|--:|\n| 1 | 2 |\n\n", "\n")
  assert.equal(table?.type.name, "table")
  assert.equal(table?.childCount, 2)
  assert.equal(table?.child(0).child(0).attrs.align, "left")
  assert.equal(gfmTableFromText("a | b\n--- | ---\n1 | 2", "\n")?.childCount, 2)
  assert.equal(gfmTableFromText("| a | b |", "\n"), null)
  assert.equal(gfmTableFromText("intro\n\n| a |\n| --- |\n", "\n"), null)
  assert.equal(gfmTableFromText("| a |\n| --- |\n\nafter", "\n"), null)
  assert.equal(gfmTableFromText("plain text", "\n"), null)
})

function clipboard(data: Record<string, string>): DataTransfer {
  return {getData: (type: string) => data[type] ?? ""} as unknown as DataTransfer
}

function paste(state: EditorState, data: Record<string, string>): EditorState | null {
  const view = {state, dispatch: (tr: Transaction) => { view.state = view.state.applyTransaction(tr).state }}
  return pasteGfmTable(view, clipboard(data), "\n") ? view.state : null
}

test("pasting a GFM table as plain text inserts a table that keeps the pasted row bytes", () => {
  const doc = open("before\n\nafter\n")
  let state = emptyParagraphAfterFirst(doc.state)
  const text = "|a|  b |\r\n|:-|---|\r\n|1|2|\r\n"
  state = paste(state, {"text/plain": text})!
  assert.equal(state.doc.child(1).type.name, "table")
  assert.equal(doc.source(state), "before\n\n|a|  b |\n|:-|---|\n|1|2|\n\nafter\n")

  // Mid-paragraph, the table splits it like any pasted block.
  const para = open("left right\n")
  state = para.state.apply(para.state.tr.setSelection(TextSelection.create(para.state.doc, 5)))
  state = paste(state, {"text/plain": "| a |\n| - |"})!
  assert.deepEqual([...Array(state.doc.childCount).keys()].map((index) => state.doc.child(index).type.name).slice(0, 3),
    ["paragraph", "table", "paragraph"])
})

test("GFM paste leaves other pastes alone", () => {
  const doc = open("para\n")
  const state = caretAtEnd(doc.state, "para")
  const table = "| a |\n| --- |\n"
  assert.equal(paste(state, {"text/plain": "just text | with a pipe"}), null)
  assert.equal(paste(state, {"text/plain": `intro\n\n${table}`}), null)
  assert.equal(paste(state, {"text/plain": table, "text/html": "<table data-pm-slice=\"1 1 []\"><tr><td>a</td></tr></table>"}), null)
  assert.equal(paste(state, {"text/plain": table, "text/html": "<table><tr><td>a</td></tr></table>"}), null)
  assert.ok(paste(state, {"text/plain": table, "text/html": "<pre>| a |</pre>"}), "code-editor HTML is not a table")

  const inTable = open("| a |\n| --- |\n")
  const inCell = inTable.state.apply(inTable.state.tr.setSelection(caretInCell(inTable.state.doc, cellPos(tableAt(inTable.state.doc, 0)!, 0, 0))))
  assert.equal(paste(inCell, {"text/plain": table}), null, "cell paste keeps its own handling")

  const code = open("```\nx\n```\n\n# Title\n")
  assert.equal(paste(caretAtEnd(code.state, "x"), {"text/plain": table}), null, "a code block takes the text verbatim")
  assert.equal(paste(caretAtEnd(code.state, "Title"), {"text/plain": table}), null, "so does a heading")
})
