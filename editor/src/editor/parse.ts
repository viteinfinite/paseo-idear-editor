/**
 * Markdown source -> ProseMirror document, plus the bytes of every top-level
 * block.
 *
 * `MarkdownDocument` supplies the top-level block index, exact source ranges,
 * per-block spellings and plugin validation. This module adds what ProseMirror
 * needs and the old surface never had: list structure per item, and an inline
 * tree with no offset maps, because ProseMirror maps DOM positions itself.
 *
 * The returned `sourceOf` map is the whole preservation mechanism. It is keyed
 * by node identity, and ProseMirror keeps that identity for every node the user
 * does not touch, so a clean block can always be re-emitted verbatim.
 */

import type {SyntaxNode} from "@lezer/common"
import {GFM, parser as commonMarkParser} from "@lezer/markdown"
import {MarkdownDocument, type Block, type MarkdownBlockPlugin, type PluginBlock, type Range} from "../markdown-document.js"
import {Fragment, Mark, Node as ProseMirrorNode} from "prosemirror-model"
import {schema, type Align} from "./schema.js"
import {blockBodyEnd, inferStyleProfile, type MarkdownStyleProfile} from "./style-profile.js"
import {trapsCursor} from "./trailing-paragraph.js"
import {frontmatterNode} from "./frontmatter/source.js"

/** Original bytes of one table row, without container prefixes or line ending. */
export interface RowSource {
  bytes: string
  /** The line ending that followed the row, so mixed endings survive. */
  ending: string
  table: ParsedTable
  /** The row's index in the parsed table. */
  index: number
  /** Whether the row spelled exactly the table's column count. */
  exact: boolean
}

/**
 * The rows parsed from one table. Undo rebuilds a row rather than restoring
 * the parsed node, so the serializer matches it against these by position.
 */
export interface ParsedTable {
  rows: readonly ProseMirrorNode[]
  delimiterEnding: string
}

/**
 * Keyed by node identity like `sourceOf`, one level deeper: a row the user has
 * not touched is written back from here. Rows are unique objects, so one map
 * serves every document.
 */
export const rowSourceOf: WeakMap<ProseMirrorNode, RowSource> = new WeakMap()

/** Original bytes of one top-level block and the bytes that followed it. */
export interface BlockSource {
  body: string
  trailing: string
  following: ProseMirrorNode | null
}

export interface SourceProjection extends WeakMap<ProseMirrorNode, BlockSource> {
  frontmatterOriginal?: ProseMirrorNode
  /** Semantic plugin edits retain their original adjacency without replacing undo's caches. */
  originalNodes?: WeakMap<ProseMirrorNode, ProseMirrorNode>
}

export interface ParsedDocument {
  doc: ProseMirrorNode
  sourceOf: SourceProjection
  profile: MarkdownStyleProfile
  markdown: MarkdownDocument
}

export interface ParseOptions {
  plugins?: readonly MarkdownBlockPlugin[]
}

export function parseMarkdown(source: string, options: ParseOptions = {}): ParsedDocument {
  const markdown = MarkdownDocument.open(source, {plugins: options.plugins})
  const profile = inferStyleProfile(markdown)
  const sourceOf: SourceProjection = new WeakMap()
  const blocks = markdown.blocks
  const children: ProseMirrorNode[] = []
  let cursor = 0

  for (const [index, block] of blocks.entries()) {
    // Insurance, not decoration: a serializer must never drop bytes the index
    // failed to classify. Anything skipped becomes a verbatim atom.
    if (block.sourceRange.start > cursor) {
      const skipped = source.slice(cursor, block.sourceRange.start)
      if (skipped.trim()) {
        const atom = schema.nodes.source_atom.create({kind: "opaque", raw: skipped.replace(/\s+$/u, "")})
        sourceOf.set(atom, {
          body: skipped.replace(/\s+$/u, ""),
          trailing: /\s+$/u.exec(skipped)?.[0] ?? "",
          following: null,
        })
        children.push(atom)
      }
    }
    const node = blockToNode(source, block, markdown)
    if (block.kind === "frontmatter") sourceOf.frontmatterOriginal = node
    if (!node) continue
    const next = blocks[index + 1]
    const end = next ? next.sourceRange.start : source.length
    const bodyEnd = blockBodyEnd(source, block.sourceRange.end)
    sourceOf.set(node, {
      body: source.slice(block.sourceRange.start, bodyEnd),
      trailing: source.slice(bodyEnd, end),
      following: null,
    })
    children.push(node)
    cursor = end
  }

  if (cursor < source.length && source.slice(cursor).trim()) {
    const rest = source.slice(cursor)
    const atom = schema.nodes.source_atom.create({kind: "opaque", raw: rest.replace(/\s+$/u, "")})
    sourceOf.set(atom, {
      body: rest.replace(/\s+$/u, ""),
      trailing: /\s+$/u.exec(rest)?.[0] ?? "",
      following: null,
    })
    children.push(atom)
  }

  // An empty document still needs somewhere to type. Its bytes are empty, so it
  // round-trips to an empty file until the user writes something.
  if (children.length === 0) {
    const empty = schema.nodes.paragraph.create()
    sourceOf.set(empty, {body: source, trailing: "", following: null})
    children.push(empty)
  }
  for (const [index, child] of children.entries()) {
    const preserved = sourceOf.get(child)!
    sourceOf.set(child, {...preserved, following: children[index + 1] ?? null})
  }
  // Added at parse time, not by a transaction, so opening a file is no edit.
  // It has no bytes; the serializer skips it and its neighbour stays last.
  if (trapsCursor(children[children.length - 1])) children.push(schema.nodes.paragraph.create())
  return {doc: schema.nodes.doc.create(null, children), sourceOf, profile, markdown}
}

function blockToNode(source: string, block: Block, markdown: MarkdownDocument): ProseMirrorNode {
  const raw = source.slice(block.sourceRange.start, block.sourceRange.end)
  switch (block.kind) {
    case "frontmatter":
      return frontmatterNode(source.slice(block.sourceRange.start, block.sourceRange.end), schema)
    case "paragraph":
      return schema.nodes.paragraph.create(null, inlineContent(source, block.nodeRange, markdown))
    case "heading":
      return schema.nodes.heading.create(
        {level: block.syntax.headingLevel ?? 1, style: block.syntax.headingStyle ?? "atx"},
        inlineContent(source, headingContentRange(source, block), markdown),
      )
    case "horizontal-rule":
      return schema.nodes.horizontal_rule.create({spelling: thematicSpelling(raw.trim()[0])})
    case "fenced-code":
      return codeBlockNode(source, block)
    case "blockquote":
      return blockquoteNode(source, block, markdown)
    case "bullet-list":
    case "ordered-list":
      return listNode(source, block, markdown)
    case "plugin":
      return pluginNode(source, block as PluginBlock)
    case "table":
      return tableNode(source, block.sourceRange, []) ?? schema.nodes.source_atom.create({kind: "opaque", raw})
    default:
      return schema.nodes.source_atom.create({kind: block.kind, raw})
  }
}

/* -------------------------------------------------------------------------- */
/* Blocks                                                                      */
/* -------------------------------------------------------------------------- */

function headingContentRange(source: string, block: Block): Range {
  if (block.syntax.headingStyle === "setext") {
    const newline = source.indexOf("\n", block.nodeRange.start)
    const end = newline < 0 || newline > block.nodeRange.end ? block.nodeRange.end : newline
    return {start: block.nodeRange.start, end: trimTrailingSpace(source, block.nodeRange.start, end)}
  }
  const raw = source.slice(block.nodeRange.start, block.nodeRange.end)
  const opener = /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/u.exec(raw)
  const start = block.nodeRange.start + (opener?.[0].length ?? 0)
  const closing = /[ \t]+#+[ \t]*$/u.exec(source.slice(start, block.nodeRange.end))
  const end = closing ? start + closing.index : block.nodeRange.end
  return {start, end: trimTrailingSpace(source, start, end)}
}

/** `-`, `*` or `_` decides which of the three legal spellings this rule uses. */
function thematicSpelling(first: string | undefined): "---" | "***" | "___" {
  return first === "*" ? "***" : first === "_" ? "___" : "---"
}

function codeBlockNode(source: string, block: Block): ProseMirrorNode {
  const fenceChar = block.syntax.fenceChar ?? "`"
  const fenceLength = block.syntax.fenceLength ?? 3
  const body = fencedBodyRange(source, block, fenceChar, fenceLength)
  const text = source.slice(body.start, body.end)
  return schema.nodes.code_block.create(
    {info: block.syntax.fenceInfo ?? "", fenceChar, fenceLength, closed: new RegExp(`\\n[ \\t]{0,3}${fenceChar}{${fenceLength},}[ \\t]*$`, "u").test(source.slice(block.nodeRange.start, block.nodeRange.end))},
    text ? schema.text(text) : null,
  )
}

/** The bytes between the opening fence line and the closing fence, exclusive. */
function fencedBodyRange(source: string, block: Block, fenceChar: string, fenceLength: number): Range {
  const openerEnd = source.indexOf("\n", block.nodeRange.start)
  if (openerEnd < 0 || openerEnd >= block.nodeRange.end) {
    return {start: block.nodeRange.end, end: block.nodeRange.end}
  }
  const start = openerEnd + 1
  // Neither backtick nor tilde is a regex metacharacter, and `\`` is an illegal
  // identity escape under the `u` flag, so the character is interpolated bare.
  const closer = new RegExp(`(?:^|\\n)[ \\t]{0,3}${fenceChar}{${fenceLength},}[ \\t]*$`, "u")
  const tail = source.slice(start, block.nodeRange.end)
  const match = closer.exec(tail)
  const end = match ? start + match.index : block.nodeRange.end
  return {start, end: Math.max(start, end)}
}

function blockquoteNode(source: string, block: Block, markdown: MarkdownDocument): ProseMirrorNode {
  const node = findSyntaxNode(markdown, block.nodeRange, "Blockquote")
  const children = node ? containerChildren(source, node, markdown) : []
  return schema.nodes.blockquote.create(
    null,
    children.length > 0 ? children : [schema.nodes.paragraph.create()],
  )
}

/**
 * One block per list, one child per item — the structure the old surface could
 * not express, which is why items after the first showed their raw markers.
 */
function listNode(source: string, block: Block, markdown: MarkdownDocument): ProseMirrorNode {
  const ordered = block.kind === "ordered-list"
  const listSyntax = findSyntaxNode(markdown, block.nodeRange, ordered ? "OrderedList" : "BulletList")
  const items = listSyntax ? childrenNamed(listSyntax, "ListItem") : []
  const itemNodes = items.map((item) => listItemNode(source, item, markdown))
  const type = ordered ? schema.nodes.ordered_list : schema.nodes.bullet_list
  const attrs = ordered
    ? {order: orderedStart(block.syntax.listMarker), delimiter: block.syntax.orderedDelimiter ?? "."}
    : {marker: (block.syntax.listMarker ?? "-").trim() || "-"}
  return type.create(
    attrs,
    itemNodes.length > 0 ? itemNodes : [schema.nodes.list_item.create(null, schema.nodes.paragraph.create())],
  )
}

function orderedStart(marker: string | undefined): number {
  const parsed = Number.parseInt((marker ?? "1").replace(/[^\d]/gu, ""), 10)
  return Number.isNaN(parsed) ? 1 : parsed
}

function listItemNode(source: string, item: SyntaxNode, markdown: MarkdownDocument): ProseMirrorNode {
  const task = taskState(source, item)
  const children = containerChildren(source, item, markdown, task !== null)
  return schema.nodes.list_item.create(
    {task},
    children.length > 0 ? children : [schema.nodes.paragraph.create()],
  )
}

function taskState(source: string, item: SyntaxNode): boolean | null {
  const marker = childrenNamed(item, "Task")[0] ?? item
  const box = descendantNamed(marker, "TaskMarker")
  if (!box) return null
  return /x/iu.test(source.slice(box.from, box.to))
}

/**
 * Children of a container node (list item or blockquote) as ProseMirror blocks.
 * A task item's checkbox lives inside its first paragraph in the Lezer tree, so
 * those bytes are skipped rather than treated as text.
 */
function containerChildren(
  source: string,
  container: SyntaxNode,
  markdown: MarkdownDocument,
  skipTaskMarker = false,
): ProseMirrorNode[] {
  const children: ProseMirrorNode[] = []
  let firstParagraph = true
  for (let child = container.firstChild; child; child = child.nextSibling) {
    const name = child.type.name
    if (name === "ListMark" || name === "QuoteMark" || name === "TaskMarker") continue
    if (name === "Task") {
      const range = afterTaskMarker(source, child, {start: child.from, end: child.to})
      children.push(schema.nodes.paragraph.create(null, inlineContent(source, range, markdown)))
      firstParagraph = false
      continue
    }
    if (name === "Paragraph") {
      let range: Range = {start: child.from, end: child.to}
      if (firstParagraph && skipTaskMarker) range = afterTaskMarker(source, child, range)
      children.push(schema.nodes.paragraph.create(null, inlineContent(source, range, markdown)))
      firstParagraph = false
      continue
    }
    if (name === "BulletList" || name === "OrderedList") {
      children.push(nestedListNode(source, child, markdown))
      continue
    }
    if (name === "Blockquote") {
      children.push(schema.nodes.blockquote.create(null, containerChildren(source, child, markdown)))
      continue
    }
    if (/^ATXHeading[1-6]$/u.test(name)) {
      const level = Number(name.slice("ATXHeading".length))
      const opener = /^[ \t]{0,3}#{1,6}[ \t]*/u.exec(source.slice(child.from, child.to))
      children.push(schema.nodes.heading.create(
        {level, style: "atx"},
        inlineContent(source, {start: child.from + (opener?.[0].length ?? 0), end: child.to}, markdown),
      ))
      continue
    }
    if (name === "FencedCode") {
      children.push(nestedCodeBlock(source, child))
      continue
    }
    const table = name === "Table" ? tableNode(source, {start: child.from, end: child.to}, containerPrefixes(source, child)) : null
    if (table) {
      children.push(table)
      continue
    }
    children.push(schema.nodes.source_atom.create({kind: "opaque", raw: unprefixedSource(source, child)}))
  }
  return children
}

type ContainerPrefix = {kind: "quote"} | {kind: "indent"; column: number}

/**
 * A nested block's bytes with each continuation line's container prefixes
 * (`> `, list indentation) removed. Regenerating the container adds exactly
 * one prefix per line back, so bytes kept here would be prefixed twice.
 */
function unprefixedSource(source: string, node: SyntaxNode): string {
  const raw = source.slice(node.from, node.to)
  if (!raw.includes("\n")) return raw
  const prefixes = containerPrefixes(source, node)
  return raw
    .split(/(?<=\n)/u)
    .map((line, index) => (index === 0 ? line : withoutPrefixes(line, prefixes)))
    .join("")
}

/** The prefixes a continuation line of `node` carries, outermost first. */
function containerPrefixes(source: string, node: SyntaxNode): ContainerPrefix[] {
  const prefixes: ContainerPrefix[] = []
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type.name === "Blockquote") prefixes.unshift({kind: "quote"})
    if (parent.type.name === "ListItem") prefixes.unshift({kind: "indent", column: listContentColumn(source, parent)})
  }
  return prefixes
}

/** The column where a list item's content starts, as CommonMark measures it. */
function listContentColumn(source: string, item: SyntaxNode): number {
  const mark = childrenNamed(item, "ListMark")[0]
  if (!mark) return 0
  const lineStart = source.lastIndexOf("\n", mark.from - 1) + 1
  const markEnd = columnAfter(source.slice(lineStart, mark.to), 0)
  const rest = /^[ \t]*/u.exec(source.slice(mark.to))![0]
  const width = columnAfter(rest, markEnd) - markEnd
  const blank = /^[ \t]*(?:\r?\n|$)/u.test(source.slice(mark.to))
  return blank || width > 4 ? markEnd + 1 : markEnd + width
}

/**
 * A continuation line without its container prefixes. A tab that crosses a
 * list item's content column is split, and the columns past it stay as spaces.
 */
function withoutPrefixes(line: string, prefixes: readonly ContainerPrefix[]): string {
  let index = 0
  let column = 0
  let carried = 0
  for (const prefix of prefixes) {
    if (prefix.kind === "quote") {
      if (carried) break
      const marker = /^ {0,3}> ?/u.exec(line.slice(index))
      // A lazy continuation line has no marker, and nothing inside it either.
      if (!marker) break
      index += marker[0].length
      column += marker[0].length
      continue
    }
    if (carried) {
      const used = Math.min(carried, prefix.column - column)
      carried -= used
      column += used
    }
    while (index < line.length && column < prefix.column && (line[index] === " " || line[index] === "\t")) {
      const next = columnAfter(line[index], column)
      index += 1
      if (next > prefix.column) {
        carried = next - prefix.column
        column = prefix.column
      } else {
        column = next
      }
    }
  }
  return " ".repeat(carried) + line.slice(index)
}

function columnAfter(text: string, start: number): number {
  let column = start
  for (const char of text) column = char === "\t" ? column + 4 - (column % 4) : column + 1
  return column
}

function afterTaskMarker(source: string, paragraph: SyntaxNode, range: Range): Range {
  const box = descendantNamed(paragraph, "TaskMarker")
  if (!box) return range
  let start = box.to
  while (start < range.end && /[ \t]/u.test(source[start])) start += 1
  return {start, end: range.end}
}

function nestedListNode(source: string, list: SyntaxNode, markdown: MarkdownDocument): ProseMirrorNode {
  const ordered = list.type.name === "OrderedList"
  const items = childrenNamed(list, "ListItem")
  const firstMark = items[0] ? descendantNamed(items[0], "ListMark") : null
  const marker = firstMark ? source.slice(firstMark.from, firstMark.to) : ordered ? "1." : "-"
  const type = ordered ? schema.nodes.ordered_list : schema.nodes.bullet_list
  const attrs = ordered
    ? {order: orderedStart(marker), delimiter: marker.endsWith(")") ? ")" : "."}
    : {marker}
  return type.create(attrs, items.map((item) => listItemNode(source, item, markdown)))
}

function nestedCodeBlock(source: string, node: SyntaxNode): ProseMirrorNode {
  const raw = unprefixedSource(source, node)
  const opener = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)/u.exec(raw)
  const fenceChar = (opener?.[1][0] ?? "`") as "`" | "~"
  const fenceLength = opener?.[1].length ?? 3
  const lines = raw.split("\n")
  const lastLine = lines.at(-1) ?? ""
  const closed = new RegExp(`^[ \\t]{0,3}${fenceChar}{3,}[ \\t]*$`, "u").test(lastLine)
  const body = lines.slice(1, lines.length - (closed ? 1 : 0)).join("\n")
  return schema.nodes.code_block.create(
    {info: (opener?.[2] ?? "").trim(), fenceChar, fenceLength, closed},
    body ? schema.text(body) : null,
  )
}

const tableParser = commonMarkParser.configure(GFM)

/**
 * A GFM table at any depth, or `null` if its lines are no table on their own.
 *
 * The table is reparsed from its own lines, without container prefixes and
 * carriage returns: row bytes are those lines, and Lezer does not recognise a
 * delimiter row ending in `|\r`. It emits no `TableCell` for an empty cell,
 * so cells are the segments between a row's pipes and the delimiter row sets
 * the column count. A row with more or fewer cells is cut or padded to that
 * count in the model; its original bytes stay in `rowSourceOf` until edited.
 */
function tableNode(source: string, range: Range, prefixes: readonly ContainerPrefix[]): ProseMirrorNode | null {
  const lines = tableLines(source, range, prefixes)
  const text = lines.map((line) => line.text).join("\n")
  const table = tableParser.parse(text).topNode.firstChild
  if (table?.type.name !== "Table" || table.from !== lines[0].text.length - lines[0].text.trimStart().length) return null
  const lineOf = (node: SyntaxNode) => lines[text.slice(0, node.from).split("\n").length - 1]
  const delimiterRow = childrenNamed(table, "TableDelimiter")[0]
  const delimiterLine = delimiterRow ? lineOf(delimiterRow) : {text: "", ending: ""}
  const aligns = delimiterAlignments(delimiterLine.text)
  const rows: ProseMirrorNode[] = []
  const parsed: ParsedTable = {rows, delimiterEnding: delimiterLine.ending}
  let pipes = {leadingPipe: true, trailingPipe: true}
  for (let child = table.firstChild; child; child = child.nextSibling) {
    const header = child.type.name === "TableHeader"
    if (!header && child.type.name !== "TableRow") continue
    const type = header ? schema.nodes.table_header : schema.nodes.table_cell
    const {cells, leadingPipe, trailingPipe} = cellRanges(text, child)
    if (header) pipes = {leadingPipe, trailingPipe}
    const row = schema.nodes.table_row.create(null, aligns.map((align, column) => (
      type.create({align}, cells[column] ? cellContent(text, child, cells[column]) : null)
    )))
    const line = lineOf(child)
    rowSourceOf.set(row, {bytes: line.text, ending: line.ending, table: parsed, index: rows.length, exact: cells.length === aligns.length})
    rows.push(row)
  }
  const delimiter = delimiterLine.text
  if (rows.length === 0 || text.slice(table.to).trim()) return null
  return schema.nodes.table.create({
    ...pipes,
    delimiter,
    lineEnding: /\r\n|\r|\n/u.exec(source.slice(range.start, range.end))?.[0] ?? null,
  }, rows)
}

/** A table's lines without container prefixes or line endings. */
function tableLines(source: string, range: Range, prefixes: readonly ContainerPrefix[]): {text: string; ending: string}[] {
  const lineStart = source.lastIndexOf("\n", range.start - 1) + 1
  const offset = range.start - lineStart
  return source.slice(lineStart, range.end).split(/(?<=\n)/u).map((piece, index) => {
    const ending = /\r?\n$/u.exec(piece)?.[0] ?? ""
    const line = piece.slice(0, piece.length - ending.length).replace(/\r$/u, "")
    // A list marker on the table's first line belongs to the item, not the row.
    const marker = index === 0 && withoutPrefixes(line.slice(0, offset), prefixes).trim()
    return {text: marker ? line.slice(offset) : withoutPrefixes(line, prefixes), ending}
  })
}

/** One `Align` per delimiter cell: `:--` left, `--:` right, `:-:` center. */
export function delimiterAlignments(delimiter: string): Align[] {
  const cells = delimiter.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|")
  return cells.map((cell) => {
    const text = cell.trim()
    const left = text.startsWith(":")
    const right = text.length > 1 && text.endsWith(":")
    return left && right ? "center" : left ? "left" : right ? "right" : null
  })
}

function cellRanges(source: string, row: SyntaxNode): {cells: Range[]; leadingPipe: boolean; trailingPipe: boolean} {
  const pipes = childrenNamed(row, "TableDelimiter")
  const end = trimSpace(source, row.from, row.to).end
  const cells: Range[] = []
  let cursor = row.from
  for (const pipe of pipes) {
    if (pipe.from > row.from) cells.push(trimSpace(source, cursor, pipe.from))
    cursor = pipe.to
  }
  if (cursor < end) cells.push(trimSpace(source, cursor, end))
  return {cells, leadingPipe: pipes[0]?.from === row.from, trailingPipe: pipes.at(-1)?.to === end}
}

function cellContent(source: string, row: SyntaxNode, range: Range): Fragment {
  if (range.start >= range.end) return Fragment.empty
  const cell = childrenNamed(row, "TableCell").find((node) => node.from <= range.start && node.to >= range.end) ?? row
  return Fragment.fromArray(inlineChildren(source, cell, range, Mark.none).map(cellInline))
}

/**
 * GFM removes `\|` escapes from a cell before inline parsing, so code spans
 * and link destinations hold a bare `|`. `<br>` is the only way to spell a
 * line break in a cell, so it is a break rather than opaque HTML.
 */
function cellInline(node: ProseMirrorNode): ProseMirrorNode {
  if (node.type === schema.nodes.inline_verbatim && /^<br\s*\/?>$/iu.test(node.attrs.raw)) {
    return schema.nodes.hard_break.create({spelling: node.attrs.raw}, null, node.marks)
  }
  if (!node.isText) return node
  const unescape = (value: unknown) => (value === null ? null : String(value).replace(/\\\|/gu, "|"))
  const marks = node.marks.map((mark) => (mark.type === schema.marks.link
    ? schema.marks.link.create({...mark.attrs, href: unescape(mark.attrs.href), title: unescape(mark.attrs.title)})
    : mark))
  const text = schema.marks.code.isInSet(node.marks) ? node.text!.replace(/\\\|/gu, "|") : node.text!
  return schema.text(text, marks)
}

function trimSpace(source: string, start: number, end: number): Range {
  let from = start
  let to = end
  while (from < to && /\s/u.test(source[from])) from += 1
  while (to > from && /\s/u.test(source[to - 1])) to -= 1
  return {start: from, end: to}
}

function pluginNode(source: string, block: PluginBlock): ProseMirrorNode {
  return schema.nodes.plugin_block.create({
    pluginId: block.pluginId,
    raw: source.slice(block.sourceRange.start, block.sourceRange.end),
    state: block.state,
    fenceChar: block.syntax.fenceChar ?? "`",
    fenceLength: block.syntax.fenceLength ?? 3,
    body: block.rawBody,
  })
}

/* -------------------------------------------------------------------------- */
/* Inline                                                                      */
/* -------------------------------------------------------------------------- */

const INLINE_CONTAINERS: Record<string, true> = {
  StrongEmphasis: true,
  Emphasis: true,
  Strikethrough: true,
  InlineCode: true,
  Link: true,
  Autolink: true,
}

const INLINE_NODES: Record<string, true> = {
  ...INLINE_CONTAINERS,
  Escape: true,
  Entity: true,
  HardBreak: true,
  Image: true,
  HTMLTag: true,
  Comment: true,
}

function inlineContent(source: string, range: Range, markdown: MarkdownDocument): Fragment {
  const parent = findInlineParent(markdown, range)
  const nodes = parent
    ? inlineChildren(source, parent, range, Mark.none)
    : [...textNodes(source, range, Mark.none)]
  return Fragment.fromArray(nodes)
}

function inlineChildren(source: string, parent: SyntaxNode, range: Range, marks: readonly Mark[]): ProseMirrorNode[] {
  const nodes: ProseMirrorNode[] = []
  let cursor = range.start
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.to <= range.start || child.from >= range.end) continue
    if (child.from > cursor) nodes.push(...textNodes(source, {start: cursor, end: child.from}, marks))
    // A continuation line's `> ` belongs to its quote, and a line's leading
    // whitespace after a break is not content, so neither becomes text.
    if (child.type.name !== "QuoteMark") nodes.push(...inlineNode(source, child, marks))
    cursor = child.type.name === "QuoteMark" || child.type.name === "HardBreak"
      ? skipSpace(source, child.to, range.end)
      : child.to
  }
  if (cursor < range.end) nodes.push(...textNodes(source, {start: cursor, end: range.end}, marks))
  return nodes
}

function inlineNode(source: string, node: SyntaxNode, marks: readonly Mark[]): ProseMirrorNode[] {
  const name = node.type.name
  // A span over several lines of a quote or list keeps no container prefixes.
  const raw = unprefixedSource(source, node)

  if (name === "Escape") {
    return [schema.text(raw.slice(1), marks)]
  }
  if (name === "Entity") {
    // An entity this module cannot decode keeps its bytes rather than turning
    // into text that the serializer would have to escape.
    const decoded = decodeEntity(raw)
    return [decoded === raw ? schema.nodes.inline_verbatim.create({raw}, null, marks) : schema.text(decoded, marks)]
  }
  if (name === "HardBreak") {
    return [schema.nodes.hard_break.create({spelling: raw.replace(/[\r\n]+$/u, "")}, null, marks)]
  }
  if (name === "Image" || name === "HTMLTag" || name === "Comment") {
    return [schema.nodes.inline_verbatim.create({raw}, null, marks)]
  }
  if (name === "InlineCode") {
    const delimiters = /^(`+)([\s\S]*?)(`+)$/u.exec(raw)
    const text = delimiters ? delimiters[2] : raw
    const marker = delimiters?.[1] ?? "`"
    return text ? [schema.text(text, [...marks, schema.marks.code.create({marker})])] : []
  }
  if (name === "StrongEmphasis" || name === "Emphasis" || name === "Strikethrough") {
    const markerNode = delimiterMarks(node)[0]
    const marker = markerNode ? source.slice(markerNode.from, markerNode.to) : ""
    const mark = name === "StrongEmphasis"
      ? schema.marks.strong.create({marker: marker === "__" ? "__" : "**"})
      : name === "Emphasis"
        ? schema.marks.em.create({marker: marker === "_" ? "_" : "*"})
        : schema.marks.strikethrough.create()
    const inner = contentRangeOf(node)
    return inlineChildren(source, node, inner, [...marks, mark])
  }
  if (name === "Link") {
    return linkNodes(source, node, marks)
  }
  if (name === "Autolink") {
    // `<https://x.dev>` has no editable label, so its bytes travel as one atom.
    return [schema.nodes.inline_verbatim.create({raw}, null, marks)]
  }
  if (INLINE_CONTAINERS[name]) {
    return inlineChildren(source, node, {start: node.from, end: node.to}, marks)
  }
  return [...textNodes(source, {start: node.from, end: node.to}, marks)]
}

function linkNodes(source: string, node: SyntaxNode, marks: readonly Mark[]): ProseMirrorNode[] {
  const marksInLink = childrenNamed(node, "LinkMark")
  const url = descendantNamed(node, "URL")
  const title = descendantNamed(node, "LinkTitle")
  if (marksInLink.length < 2 || !url) {
    // A reference link or anything unusual: keep the bytes rather than guess.
    return [schema.nodes.inline_verbatim.create({raw: unprefixedSource(source, node)}, null, marks)]
  }
  const label = {start: marksInLink[0].to, end: marksInLink[1].from}
  const mark = schema.marks.link.create({
    href: source.slice(url.from, url.to),
    title: title ? source.slice(title.from, title.to).replace(/^["'(]|["')]$/gu, "") : null,
  })
  return inlineChildren(source, node, label, [...marks, mark])
}

function textNodes(source: string, range: Range, marks: readonly Mark[]): ProseMirrorNode[] {
  const text = source.slice(range.start, range.end)
  if (!text) return []
  // A newline inside a paragraph is a soft break: Markdown renders it as a
  // space, and keeping it as text would put a literal newline in an inline node.
  const parts = text.split(/\r?\n/u)
  const nodes: ProseMirrorNode[] = []
  for (const [index, part] of parts.entries()) {
    if (index > 0) nodes.push(schema.nodes.hard_break.create({spelling: ""}, null, marks))
    // Continuation indentation (a list item's, for one) is not paragraph text.
    const text = index > 0 ? part.replace(/^[ \t]+/u, "") : part
    if (text) nodes.push(schema.text(text, marks))
  }
  return nodes
}

function skipSpace(source: string, start: number, end: number): number {
  let cursor = start
  while (cursor < end && (source[cursor] === " " || source[cursor] === "\t")) cursor += 1
  return cursor
}


function contentRangeOf(node: SyntaxNode): Range {
  const marks = delimiterMarks(node)
  const opener = marks[0]
  const closer = marks.at(-1)
  if (!opener || !closer || opener === closer) return {start: node.from, end: node.to}
  return {start: opener.to, end: closer.from}
}

/** Lezer names strikethrough's `~~` `StrikethroughMark`, not `EmphasisMark`. */
function delimiterMarks(node: SyntaxNode): SyntaxNode[] {
  const marks: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === "EmphasisMark" || child.type.name === "StrikethroughMark") marks.push(child)
  }
  return marks
}

/* -------------------------------------------------------------------------- */
/* Tree helpers                                                                */
/* -------------------------------------------------------------------------- */

function findSyntaxNode(markdown: MarkdownDocument, range: Range, name: string): SyntaxNode | null {
  let found: SyntaxNode | null = null
  const visit = (node: SyntaxNode): void => {
    if (node.from > range.start || node.to < range.end) return
    if (node.type.name === name && !found) found = node
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child)
  }
  visit(markdown.syntax.topNode)
  return found
}

/** The innermost non-inline node whose range covers the content. */
function findInlineParent(markdown: MarkdownDocument, range: Range): SyntaxNode | null {
  let best: SyntaxNode | null = null
  const visit = (node: SyntaxNode): void => {
    if (node.from > range.start || node.to < range.end) return
    if (!INLINE_NODES[node.type.name] && (!best || node.to - node.from <= best.to - best.from)) best = node
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child)
  }
  visit(markdown.syntax.topNode)
  return best
}

function childrenNamed(node: SyntaxNode, name: string): SyntaxNode[] {
  const result: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === name) result.push(child)
  }
  return result
}

function descendantNamed(node: SyntaxNode, name: string): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === name) return child
    const nested = descendantNamed(child, name)
    if (nested) return nested
  }
  return null
}

function trimTrailingSpace(source: string, start: number, end: number): number {
  let cursor = end
  while (cursor > start && /[ \t]/u.test(source[cursor - 1])) cursor -= 1
  return cursor
}

const NAMED_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&nbsp;": "\u00a0",
}

function decodeEntity(value: string): string {
  if (value in NAMED_ENTITIES) return NAMED_ENTITIES[value]
  const decimal = /^&#(\d+);$/u.exec(value)
  if (decimal) return String.fromCodePoint(Number(decimal[1]))
  const hexadecimal = /^&#x([\da-f]+);$/iu.exec(value)
  if (hexadecimal) return String.fromCodePoint(Number.parseInt(hexadecimal[1], 16))
  return value
}
