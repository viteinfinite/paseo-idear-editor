import assert from "node:assert/strict"
import test from "node:test"
import {closeHistory, history, redo, undo} from "prosemirror-history"
import type {Node as ProseMirrorNode} from "prosemirror-model"
import {EditorState, TextSelection, type Transaction} from "prosemirror-state"
import {addColumn, addRow, moveTableRow, removeRow, TableMap, tableEditing} from "prosemirror-tables"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {renderableHref} from "../src/editor/link-policy.js"
import {serialize} from "../src/editor/serialize.js"
import {taskFromInput} from "../src/editor/commands.js"

/** Tables that must survive an open/serialize cycle untouched. */
const TABLES: Record<string, string> = {
  padded: "|  A | B   |\n| --- | --- |\n| 1   | 2   |\n",
  noOuterPipes: "a | b\n--|--\n1 | 2\n",
  alignment: "| L | C | R | N |\n| :-- | :-: | --: | --- |\n| 1 | 2 | 3 | 4 |\n",
  crlf: "| a | b |\r\n| - | - |\r\n| 1 | 2 |\r\n",
  escapedPipes: "| a \\| b | `c\\|d` | [x](y\\|z) |\n| - | - | - |\n| 1 | 2 | 3 |\n",
  breaks: "| a<br>b | c<br/>d | e<br />f |\n| - | - | - |\n| 1 | 2 | 3 |\n",
  emptyCells: "| a | b |\n| - | - |\n|  | |\n| x |  |\n",
  mismatchedRows: "| a | b | c |\n| - | - | - |\n| 1 |\n| 1 | 2 | 3 | 4 |\n",
  indented: "  | a | b |\n  |---|---|\n  | 1 | 2 |   \n",
  marks: "| **b** | __u__ | _e_ | ~~s~~ | `c` | <span>h</span> |\n| - | - | - | - | - | - |\n",
  quoted: "> | a | b |\n> | - | - |\n> | 1 | 2 |\n",
  listed: "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n",
  noNewline: "| a |\n| - |\n| 1 |",
}

function open(source: string) {
  return parseMarkdown(source)
}

function tableIn(doc: ProseMirrorNode): {node: ProseMirrorNode; pos: number} {
  let found: {node: ProseMirrorNode; pos: number} | null = null
  doc.descendants((node, pos) => {
    if (!found && node.type.name === "table") found = {node, pos}
    return !found
  })
  assert.ok(found, "no table")
  return found
}

function grid(doc: ProseMirrorNode): string[][] {
  const rows: string[][] = []
  tableIn(doc).node.forEach((row) => {
    const cells: string[] = []
    row.forEach((cell) => cells.push(cell.textContent))
    rows.push(cells)
  })
  return rows
}

/** Position just inside the end of the cell at `row`, `column`. */
function cellEnd(doc: ProseMirrorNode, row: number, column: number): number {
  const {node, pos} = tableIn(doc)
  const cellPos = pos + 1 + TableMap.get(node).positionAt(row, column, node)
  return cellPos + doc.nodeAt(cellPos)!.nodeSize - 1
}

function editor(source: string, plugins = [tableEditing()]) {
  const parsed = open(source)
  let state = EditorState.create({schema, doc: parsed.doc, plugins})
  return {
    get state() { return state },
    dispatch(tr: Transaction) { state = state.apply(tr) },
    get source() { return serialize(state.doc, parsed.sourceOf, parsed.profile).source },
    typeInCell(row: number, column: number, text: string) {
      state = state.apply(state.tr.insertText(text, cellEnd(state.doc, row, column)))
    },
    /** Puts the caret in a cell, for commands that read the selection. */
    selectCell(row: number, column: number) {
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, cellEnd(state.doc, row, column))))
    },
  }
}

function tableRect(state: EditorState) {
  const {node, pos} = tableIn(state.doc)
  const map = TableMap.get(node)
  return {left: 0, top: 0, right: map.width, bottom: map.height, tableStart: pos + 1, map, table: node}
}

/** Lines that differ between two sources of equal line count, by index. */
function changedLines(before: string, after: string): number[] {
  const left = before.split("\n")
  const right = after.split("\n")
  assert.equal(left.length, right.length, "line count changed")
  return left.flatMap((line, index) => (line === right[index] ? [] : [index]))
}

test("every table fixture round-trips byte-identically with no edits", () => {
  for (const [name, source] of Object.entries(TABLES)) {
    const {doc, sourceOf, profile} = open(source)
    tableIn(doc)
    const {source: written, dirty} = serialize(doc, sourceOf, profile)
    assert.equal(written, source, `table ${name} changed`)
    assert.deepEqual(dirty, [], `table ${name} regenerated blocks`)
  }
})

test("every table fixture keeps its bytes when a quote around it is regenerated", () => {
  for (const [name, source] of Object.entries(TABLES)) {
    if (name === "crlf") continue
    const lines = `${source.replace(/\n$/u, "")}\n\nOutro`.split("\n")
    const quoted = `${lines.map((line) => (line ? `> ${line}` : ">")).join("\n")}\n`
    const e = editor(quoted)
    tableIn(e.state.doc)
    e.dispatch(e.state.tr.insertText("!", e.state.doc.content.size - 2))
    assert.equal(e.source, quoted.replace("Outro", "Outro!"), `table ${name} changed`)
  }
})

test("cells come from the pipes, the column count from the delimiter row", () => {
  assert.deepEqual(grid(open(TABLES.emptyCells).doc), [["a", "b"], ["", ""], ["x", ""]])
  assert.deepEqual(grid(open(TABLES.mismatchedRows).doc), [["a", "b", "c"], ["1", "", ""], ["1", "2", "3"]])
  assert.deepEqual(grid(open(TABLES.noOuterPipes).doc), [["a", "b"], ["1", "2"]])
  assert.deepEqual(grid(open(TABLES.crlf).doc), [["a", "b"], ["1", "2"]])

  const {node} = tableIn(open(TABLES.alignment).doc)
  node.forEach((row) => assert.deepEqual(row.content.content.map((cell) => cell.attrs.align), ["left", "center", "right", null]))
  assert.equal(node.child(0).child(0).type.name, "table_header")
  assert.equal(node.child(1).child(0).type.name, "table_cell")
})

test("table style is read from the header line", () => {
  assert.deepEqual(pick(tableIn(open(TABLES.padded).doc).node.attrs), {leadingPipe: true, trailingPipe: true, delimiter: "| --- | --- |", lineEnding: "\n"})
  assert.deepEqual(pick(tableIn(open(TABLES.noOuterPipes).doc).node.attrs), {leadingPipe: false, trailingPipe: false, delimiter: "--|--", lineEnding: "\n"})
  assert.equal(tableIn(open(TABLES.crlf).doc).node.attrs.lineEnding, "\r\n")
  assert.equal(tableIn(open(TABLES.quoted).doc).node.attrs.delimiter, "| - | - |")
})

function pick(attrs: Record<string, unknown>) {
  const {leadingPipe, trailingPipe, delimiter, lineEnding} = attrs
  return {leadingPipe, trailingPipe, delimiter, lineEnding}
}

test("cell content uses the editor's inline schema and spellings", () => {
  const row = tableIn(open(TABLES.marks).doc).node.child(0)
  const markOf = (index: number) => row.child(index).firstChild!.marks.map((mark) => [mark.type.name, mark.attrs.marker ?? null])
  assert.deepEqual(markOf(0), [["strong", "**"]])
  assert.deepEqual(markOf(1), [["strong", "__"]])
  assert.deepEqual(markOf(2), [["em", "_"]])
  assert.deepEqual(markOf(3), [["strikethrough", null]])
  assert.deepEqual(markOf(4), [["code", "`"]])
  assert.deepEqual(row.child(5).content.content.map((node) => node.type.name), ["inline_verbatim", "text", "inline_verbatim"])
})

test("escaped pipes are bare pipes in text, code spans and link destinations", () => {
  const row = tableIn(open(TABLES.escapedPipes).doc).node.child(0)
  assert.equal(row.child(0).textContent, "a | b")
  assert.equal(row.child(1).textContent, "c|d")
  assert.equal(row.child(2).firstChild!.marks[0].attrs.href, "y|z")
})

test("<br> variants in cells are hard breaks that keep their spelling", () => {
  const row = tableIn(open(TABLES.breaks).doc).node.child(0)
  assert.deepEqual(row.content.content.map((cell) => cell.child(1).type.name), ["hard_break", "hard_break", "hard_break"])
  assert.deepEqual(row.content.content.map((cell) => cell.child(1).attrs.spelling), ["<br>", "<br/>", "<br />"])

  const e = editor(TABLES.breaks)
  e.typeInCell(0, 1, "!")
  e.typeInCell(1, 0, "!")
  assert.equal(e.source, "| a<br>b | c<br/>d! | e<br />f |\n| - | - | - |\n| 1! | 2 | 3 |\n")
})

test("editing one cell regenerates only its row", () => {
  const source = "|  Name | Qty   |\n| :---- | ----: |\n| apple | 1     |\n| pear  | 2     |\n| plum  | 3     |\n"
  const e = editor(source)
  e.typeInCell(2, 0, "s")
  assert.deepEqual(changedLines(source, e.source), [3])
  assert.equal(e.source.split("\n")[3], "| pears | 2 |")

  e.typeInCell(0, 1, "!")
  assert.deepEqual(changedLines(source, e.source), [0, 3])
  assert.equal(e.source.split("\n")[0], "| Name | Qty! |")
})

test("undoing a cell edit restores the original row bytes", () => {
  const e = editor(TABLES.padded, [history(), tableEditing()])
  e.typeInCell(1, 0, "0")
  assert.equal(e.source, "|  A | B   |\n| --- | --- |\n| 10 | 2 |\n")
  assert.equal(undo(e.state, e.dispatch), true)
  assert.equal(e.source, TABLES.padded)
})

test("adding or deleting a row regenerates only the affected rows", () => {
  const source = "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |\n"
  const added = editor(source)
  added.dispatch(addRow(added.state.tr, tableRect(added.state), 2))
  assert.equal(added.source, "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n|  |  |\n| 3   | 4   |\n")

  const removed = editor(source)
  const tr = removed.state.tr
  removeRow(tr, tableRect(removed.state), 1)
  removed.dispatch(tr)
  assert.equal(removed.source, "| a   | b   |\n| --- | --- |\n| 3   | 4   |\n")
})

test("a column change regenerates every row and the delimiter in the table's style", () => {
  const e = editor("a | b\n:-|--\n1 | 2\n")
  e.dispatch(addColumn(e.state.tr, tableRect(e.state), 1))
  assert.equal(e.source, "| a |  | b |\n:-- | --- | ---\n| 1 |  | 2 |\n")

  const piped = editor(TABLES.padded)
  piped.dispatch(addColumn(piped.state.tr, tableRect(piped.state), 2))
  assert.equal(piped.source, "| A | B |  |\n| --- | --- | --- |\n| 1 | 2 |  |\n")
})

test("an alignment change regenerates the delimiter row", () => {
  const e = editor(TABLES.padded)
  const {node, pos} = tableIn(e.state.doc)
  const map = TableMap.get(node)
  const tr = e.state.tr
  for (let row = 0; row < map.height; row += 1) {
    const cellPos = pos + 1 + map.positionAt(row, 1, node)
    tr.setNodeMarkup(cellPos, null, {...tr.doc.nodeAt(cellPos)!.attrs, align: "right"})
  }
  e.dispatch(tr)
  assert.equal(e.source, "| A | B |\n| --- | --: |\n| 1 | 2 |\n")
})

test("an edited mismatched row is normalized to the header's column count", () => {
  const e = editor(TABLES.mismatchedRows)
  e.typeInCell(1, 0, "!")
  assert.equal(e.source, "| a | b | c |\n| - | - | - |\n| 1! |  |  |\n| 1 | 2 | 3 | 4 |\n")
  e.typeInCell(2, 0, "!")
  assert.equal(e.source, "| a | b | c |\n| - | - | - |\n| 1! |  |  |\n| 1! | 2 | 3 |\n")
})

test("tableEditing leaves a parsed mismatched table alone", () => {
  const e = editor(`${TABLES.mismatchedRows}\nAfter\n`)
  const table = tableIn(e.state.doc).node
  e.dispatch(e.state.tr.insertText("!", e.state.doc.content.size - 1))
  assert.equal(tableIn(e.state.doc).node, table)
  assert.equal(e.source, `${TABLES.mismatchedRows}\nAfter!\n`)
})

test("regenerated rows always have outer pipes and follow the table's line ending", () => {
  const bare = editor(TABLES.noOuterPipes)
  bare.typeInCell(1, 1, "!")
  assert.equal(bare.source, "a | b\n--|--\n| 1 | 2! |\n")
  bare.dispatch(bare.state.tr.delete(cellEnd(bare.state.doc, 1, 0) - 1, cellEnd(bare.state.doc, 1, 0)))
  assert.equal(bare.source, "a | b\n--|--\n|  | 2! |\n")

  const crlf = editor(TABLES.crlf)
  crlf.typeInCell(1, 0, "!")
  assert.equal(crlf.source, "| a | b |\r\n| - | - |\r\n| 1! | 2 |\r\n")
})

test("cell text escapes pipes, backticks, backslashes and entities, and reparses to the same text", () => {
  const e = editor(TABLES.padded)
  const end = cellEnd(e.state.doc, 1, 0)
  const tr = e.state.tr.insertText(" a|b \\ *x* &amp; R&D", end)
  tr.insert(tr.mapping.map(end), schema.text("p|`q", [schema.marks.code.create()]))
  e.dispatch(tr)
  const row = e.source.split("\n")[2]
  assert.equal(row, "| 1 a\\|b \\\\ \\*x\\* \\&amp; R&D``p\\|`q`` | 2 |")
  assert.deepEqual(grid(open(e.source).doc)[1], ["1 a|b \\ *x* &amp; R&Dp|`q", "2"])
})

test("links in cells escape pipes and render only safe hrefs", () => {
  const source = "| [safe](https://a.test/x) | [bad](javascript:alert(1)) |\n| - | - |\n"
  const e = editor(source)
  const row = tableIn(e.state.doc).node.child(0)
  const [safe, bad] = [row.child(0), row.child(1)].map((cell) => cell.firstChild!.marks[0])
  const hrefOf = (mark: typeof safe) => ((schema.marks.link.spec.toDOM!(mark, true) as unknown as [string, Record<string, string>])[1]).href
  assert.equal(hrefOf(safe), "https://a.test/x")
  assert.equal(hrefOf(bad), "#")
  assert.equal(e.source, source, "an unsafe parsed link keeps its bytes")

  e.dispatch(e.state.tr.addMark(cellEnd(e.state.doc, 0, 0) - 1, cellEnd(e.state.doc, 0, 0),
    schema.marks.link.create({href: "https://a.test/p|q"})))
  assert.equal(e.source.split("\n")[0], "| [saf](https://a.test/x)[e](https://a.test/p\\|q) | [bad](javascript:alert(1)) |")
})

test("pasted HTML links go through the same href policy", () => {
  const rule = schema.marks.link.spec.parseDOM![0] as {getAttrs: (dom: unknown) => unknown}
  const anchor = (href: string) => ({getAttribute: (name: string) => (name === "href" ? href : null)})
  assert.deepEqual(rule.getAttrs(anchor("https://a.test")), {href: "https://a.test", title: null})
  assert.equal(rule.getAttrs(anchor("javascript:alert(1)")), false)
  assert.equal(renderableHref("data:text/html,x"), null)
})

test("a table nested in a quote or list keeps one prefix per row when its container is regenerated", () => {
  const quote = editor("> Intro\n>\n> | a | b |\n> | - | - |\n> | 1 | 2 |\n")
  quote.dispatch(quote.state.tr.insertText("!", 2 + "Intro".length))
  assert.equal(quote.source, "> Intro!\n>\n> | a | b |\n> | - | - |\n> | 1 | 2 |\n")
  quote.typeInCell(1, 1, "!")
  assert.equal(quote.source, "> Intro!\n>\n> | a | b |\n> | - | - |\n> | 1 | 2! |\n")

  const list = editor(TABLES.listed)
  list.dispatch(list.state.tr.insertText("!", 3 + "item".length))
  assert.equal(list.source, "- item!\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n")
  list.typeInCell(0, 0, "!")
  assert.equal(list.source, "- item!\n\n  | a! | b |\n  | - | - |\n  | 1 | 2 |\n")
})

test("moveTableRow rebuilds every row, so a moved table regenerates all its rows", () => {
  const source = "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |\n"
  const e = editor(source)
  const rows = tableIn(e.state.doc).node.content.content
  e.selectCell(1, 0)
  assert.equal(moveTableRow({from: 2, to: 1})(e.state, e.dispatch), true)
  const moved = tableIn(e.state.doc).node.content.content
  assert.equal(moved.some((row) => rows.includes(row)), false, "prosemirror-tables 1.8.5 recreates row nodes")
  assert.equal(e.source, "| a | b |\n| --- | --- |\n| 3 | 4 |\n| 1 | 2 |\n")
})

test("an escaped pipe in a cell's link title survives regeneration", () => {
  const e = editor("| [x](u \"t\\|q\") | b |\n| - | - |\n| 1 | 2 |\n")
  assert.equal(tableIn(e.state.doc).node.child(0).child(0).firstChild!.marks[0].attrs.title, "t|q")
  e.typeInCell(0, 1, "!")
  assert.equal(e.source, "| [x](u \"t\\|q\") | b! |\n| - | - |\n| 1 | 2 |\n")
  assert.deepEqual(grid(open(e.source).doc), [["x", "b!"], ["1", "2"]])
})

test("a regenerated row of a pipe-less table cannot start a block or shift columns", () => {
  for (const first of ["- x", "+ x", "* x", "# x", "1. x", "2) x", "> x", "---", "===", "```", "<div>", "    x", ""]) {
    const e = editor("a | b\n--|--\n1 | 2\n")
    const end = cellEnd(e.state.doc, 1, 0)
    e.dispatch(e.state.tr.insertText(first, end - 1, end))
    // GFM trims cell whitespace, so an indented first cell reparses trimmed.
    const expected = grid(e.state.doc).map((row) => row.map((cell) => cell.trim()))
    assert.deepEqual(grid(open(e.source).doc), expected, `first cell ${JSON.stringify(first)}: ${e.source}`)
  }
})

function removeRowAt(e: ReturnType<typeof editor>, row: number): void {
  const tr = e.state.tr
  removeRow(tr, tableRect(e.state), row)
  e.dispatch(tr)
}

function retype(e: ReturnType<typeof editor>, row: number, column: number, text: string): void {
  const end = cellEnd(e.state.doc, row, column)
  const start = end - e.state.doc.resolve(end).parent.content.size
  e.dispatch(e.state.tr.insertText(text, start, end))
}

test("a rebuilt row never takes the bytes of a deleted row", () => {
  const extra = editor("| h | k |\n| - | - |\n| a | b | EXTRA |\n| c | d |\n")
  removeRowAt(extra, 1)
  retype(extra, 1, 0, "a")
  retype(extra, 1, 1, "b")
  assert.equal(extra.source, "| h | k |\n| - | - |\n| a | b |\n")

  const padded = editor("| h | k |\n| - | - |\n|1|2|\n| 1   | 2   |\n")
  removeRowAt(padded, 1)
  padded.typeInCell(1, 0, "x")
  retype(padded, 1, 0, "1")
  assert.equal(padded.source, "| h | k |\n| - | - |\n| 1 | 2 |\n")
})

test("a reverted edit keeps the row bytes through undo and redo", () => {
  const source = "| h | k |\n| - | - |\n| 1   | 2   |\n| 3   | 4   |\n"
  const e = editor(source, [history(), tableEditing()])
  e.typeInCell(1, 0, "x")
  e.dispatch(closeHistory(e.state.tr))
  e.typeInCell(2, 0, "y")
  assert.equal(e.source, "| h | k |\n| - | - |\n| 1x | 2 |\n| 3y | 4 |\n")
  undo(e.state, e.dispatch)
  assert.equal(e.source, "| h | k |\n| - | - |\n| 1x | 2 |\n| 3   | 4   |\n")
  undo(e.state, e.dispatch)
  assert.equal(e.source, source)
  redo(e.state, e.dispatch)
  assert.equal(e.source, "| h | k |\n| - | - |\n| 1x | 2 |\n| 3   | 4   |\n")

  const mismatched = editor("| h | k |\n| - | - |\n| a | b | EXTRA |\n")
  mismatched.typeInCell(1, 0, "x")
  retype(mismatched, 1, 0, "a")
  assert.equal(mismatched.source, "| h | k |\n| - | - |\n| a | b |\n", "an edited mismatched row stays normalized")
})

test("mixed line endings survive an edit in the table", () => {
  const source = "| a | b |\r\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n"
  const e = editor(source)
  e.typeInCell(1, 0, "!")
  assert.equal(e.source, "| a | b |\r\n| - | - |\n| 1! | 2 |\n| 3 | 4 |\n")
})

test("a task marker typed in a table cell inside a list item stays text", () => {
  const match = "[x] ".match(/^\[([ xX])\]\s$/u)!
  const e = editor("- item\n\n  | a | b |\n  | - | - |\n  |  | 2 |\n")
  e.selectCell(1, 0)
  const at = e.state.selection.from
  assert.equal(taskFromInput(e.state, match, at, at), null)

  const list = editor("- item\n")
  list.dispatch(list.state.tr.setSelection(TextSelection.create(list.state.doc, 3)))
  assert.equal(taskFromInput(list.state, match, 3, 3)?.doc.child(0).child(0).attrs.task, true)
})
