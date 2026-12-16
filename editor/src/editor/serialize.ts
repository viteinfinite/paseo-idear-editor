/**
 * ProseMirror document -> Markdown source.
 *
 * A top-level block the user has not touched is re-emitted from its original
 * bytes. ProseMirror documents are persistent, so an untouched node keeps its
 * object identity and is found in `sourceOf`; a node that changed in any way —
 * text, marks, attributes, children — is a different object and misses.
 *
 * That is why dirtiness is not computed from step maps: `addMark` and
 * `removeMark` produce empty step maps, so a step-based detector would keep
 * emitting stale bytes for every bold, italic and link toggle.
 *
 * Regeneration reads spellings from the node itself, falling back to the
 * document profile, so an edited block keeps its own syntax.
 */

import type {Mark, Node as ProseMirrorNode} from "prosemirror-model"
import {inlineDestination, inlineTitle} from "./link-policy.js"
import {delimiterAlignments, rowSourceOf, type ParsedTable, type RowSource, type SourceProjection} from "./parse.js"
import type {Align} from "./schema.js"
import type {MarkdownStyleProfile} from "./style-profile.js"
import {spelledChildCount} from "./trailing-paragraph.js"
import {frontmatterText, isFrontmatter} from "./frontmatter/source.js"

export type SerializedBlockRange = {index: number; from: number; to: number; start: number; end: number}

export interface SerializeResult {
  source: string
  /** Source offsets exclude separators; document offsets identify the owning top-level block. */
  blocks: readonly SerializedBlockRange[]
  /** Indexes of top-level children that had to be regenerated. */
  dirty: readonly number[]
}

export function serialize(
  doc: ProseMirrorNode,
  sourceOf: SourceProjection,
  profile: MarkdownStyleProfile,
): SerializeResult {
  const parts: string[] = []
  const dirty: number[] = []
  const blocks: SerializedBlockRange[] = []
  let sourceOffset = 0
  // Trailing empty paragraphs have no Markdown spelling; see trailing-paragraph.
  const total = spelledChildCount(doc)

  doc.forEach((node, offset, index) => {
    if (index >= total) return
    let cached = sourceOf.get(node)
    if (!cached && isFrontmatter(node) && sourceOf.frontmatterOriginal) {
      const original = sourceOf.get(sourceOf.frontmatterOriginal)
      if (original) {
        cached = {...original, body: frontmatterText(node).replace(/\r?\n$/u, "")}
        sourceOf.set(node, cached)
        ;(sourceOf.originalNodes ??= new WeakMap()).set(node, sourceOf.frontmatterOriginal)
      }
    }
    const following = index + 1 < total ? doc.child(index + 1) : null
    const body = cached ? cached.body : generateBlock(node, profile)
    if (!cached) dirty.push(index)

    // A gap belongs to the pair of adjacent nodes, not just its left block.
    // Insertion and removal therefore replace only the affected gap, while an
    // untouched pair retains every original byte between its nodes.
    const trailing = cached && originalNode(sourceOf, cached.following) === originalNode(sourceOf, following)
      ? cached.trailing
      : following
        ? profile.blockSeparator
        : profile.trailingLineEnding ? profile.lineEnding : ""
    blocks.push({index, from: offset, to: offset + node.nodeSize, start: sourceOffset, end: sourceOffset + body.length})
    sourceOffset += body.length + trailing.length
    parts.push(body, trailing)
    // Never overwrite original adjacency: undo must recover original gaps.
    if (!cached) sourceOf.set(node, {body, trailing, following})
  })

  return {source: parts.join(""), dirty, blocks}
}

function originalNode(sourceOf: SourceProjection, node: ProseMirrorNode | null): ProseMirrorNode | null {
  return node ? sourceOf.originalNodes?.get(node) ?? node : null
}

/* -------------------------------------------------------------------------- */
/* Blocks                                                                      */
/* -------------------------------------------------------------------------- */

function generateBlock(node: ProseMirrorNode, profile: MarkdownStyleProfile): string {
  switch (node.type.name) {
    case "paragraph":
      return inlineOf(node, profile)
    case "heading":
      return generateHeading(node, profile)
    case "code_block":
      return generateCodeBlock(node, profile)
    case "horizontal_rule":
      return node.attrs.spelling || profile.thematicBreak
    case "blockquote":
      return prefixLines(childBlocks(node, profile), "> ", profile.lineEnding)
    case "bullet_list":
    case "ordered_list":
      return generateList(node, profile)
    case "table":
      if (isFrontmatter(node)) return frontmatterText(node).replace(/\r?\n$/u, "")
      return generateTable(node, profile)
    case "source_atom":
    case "plugin_block":
      return node.attrs.raw
    default:
      throw new Error(`Cannot write Markdown for a ${node.type.name} block`)
  }
}

function generateHeading(node: ProseMirrorNode, profile: MarkdownStyleProfile): string {
  const text = inlineOf(node, profile)
  const level = node.attrs.level as number
  // Setext only spells levels 1 and 2, and cannot spell an empty heading.
  if (node.attrs.style === "setext" && level <= 2 && text) {
    return `${text}${profile.lineEnding}${(level === 1 ? "=" : "-").repeat(Math.max(3, text.length))}`
  }
  return text ? `${"#".repeat(level)} ${text}` : "#".repeat(level)
}

function generateCodeBlock(node: ProseMirrorNode, profile: MarkdownStyleProfile): string {
  const char = (node.attrs.fenceChar as string) || profile.fenceChar
  const requested = (node.attrs.fenceLength as number) || profile.fenceLength
  const body = node.textContent
  // The fence must be longer than any run of the same character inside.
  const longest = Math.max(0, ...[...body.matchAll(new RegExp(`^[ \\t]*${char}{3,}`, "gmu"))].map((match) => match[0].trim().length))
  const length = Math.max(requested, longest + 1, 3)
  const fence = char.repeat(length)
  const info = node.attrs.info ? String(node.attrs.info) : ""
  return body
    ? `${fence}${info}${profile.lineEnding}${body}${profile.lineEnding}${fence}`
    : `${fence}${info}${profile.lineEnding}${fence}`
}

function generateList(node: ProseMirrorNode, profile: MarkdownStyleProfile): string {
  const ordered = node.type.name === "ordered_list"
  const delimiter = ordered ? (node.attrs.delimiter as string) || profile.orderedDelimiter : ""
  const bullet = ordered ? "" : (node.attrs.marker as string) || profile.bullet
  const start = ordered ? (node.attrs.order as number) : 0
  const items: string[] = []

  node.forEach((item, _offset, index) => {
    const marker = ordered ? `${start + index}${delimiter} ` : `${bullet} `
    const box = item.attrs.task === null ? "" : item.attrs.task ? "[x] " : "[ ] "
    const body = childBlocks(item, profile)
    // Continuation lines align under the marker so nested content stays in the
    // item instead of ending the list.
    const indent = " ".repeat(marker.length)
    const lines = body.split(/\r\n|\r|\n/u)
    const head = `${marker}${box}${lines[0] ?? ""}`
    const rest = lines.slice(1).map((line) => (line ? `${indent}${line}` : line))
    items.push([head, ...rest].join(profile.lineEnding))
  })

  return items.join(profile.lineEnding)
}

/**
 * Rows the user has not touched keep their bytes and line endings; the
 * delimiter row keeps its bytes while the columns and alignments it spells
 * are unchanged. A regenerated row has the header's column count and
 * single-space padding, and always both outer pipes: `| a | b |`. Without
 * them a first cell such as `- x`, `# x` or `---` would start a block and end
 * the table, and a blank edge cell would shift the columns.
 */
function generateTable(node: ProseMirrorNode, profile: MarkdownStyleProfile): string {
  const aligns: Align[] = []
  node.firstChild!.forEach((cell) => aligns.push(cell.attrs.align ?? null))
  const original = node.attrs.delimiter as string | null
  const reused = original !== null && sameAlignments(delimiterAlignments(original), aligns)
  const delimiter = reused ? original : delimiterLine(aligns, node.attrs.leadingPipe as boolean, node.attrs.trailingPipe as boolean)
  const fallback = (node.attrs.lineEnding as string | null) ?? profile.lineEnding
  const parsed = parsedRows(node)
  const lines: string[] = []
  const endings: string[] = []
  node.forEach((row, _offset, index) => {
    const source = rowSourceOf.get(row) ?? parsed.twin(row, index)
    const cells = source ? [] : aligns.map((_align, column) => (column < row.childCount ? inlineOf(row.child(column), profile, true) : ""))
    lines.push(source ? source.bytes : `| ${cells.join(" | ")} |`)
    endings.push(source?.ending || parsed.endingAt(index) || fallback)
    if (index === 0) {
      lines.push(delimiter)
      endings.push((reused && parsed.table?.delimiterEnding) || fallback)
    }
  })
  return lines.map((line, index) => (index < lines.length - 1 ? line + endings[index] : line)).join("")
}

/**
 * The parsed table this table's untouched rows came from. Only while every
 * such row still sits at its parsed index, and no row was added or removed,
 * does a rebuilt row find its parsed counterpart: an equal row at the same
 * index, spelled with exactly the table's column count. Undo rebuilds rows
 * instead of restoring the parsed nodes, so a reverted edit keeps its bytes.
 */
function parsedRows(table: ProseMirrorNode): {
  table: ParsedTable | null
  twin: (row: ProseMirrorNode, index: number) => RowSource | undefined
  endingAt: (index: number) => string | undefined
} {
  let parsed: ParsedTable | null = null
  let aligned = true
  table.forEach((row, _offset, index) => {
    const source = rowSourceOf.get(row)
    if (!source) return
    if (parsed && parsed !== source.table) aligned = false
    parsed ??= source.table
    if (source.index !== index) aligned = false
  })
  const found = parsed as ParsedTable | null
  if (!found || found.rows.length !== table.childCount) aligned = false
  const at = (index: number) => (aligned && found ? rowSourceOf.get(found.rows[index]) : undefined)
  return {
    table: found,
    twin: (row, index) => {
      const source = at(index)
      return source?.exact && found!.rows[index].eq(row) ? source : undefined
    },
    endingAt: (index) => at(index)?.ending,
  }
}

function sameAlignments(left: readonly Align[], right: readonly Align[]): boolean {
  return left.length === right.length && left.every((align, index) => align === right[index])
}

function delimiterCell(align: Align): string {
  return align === "left" ? ":--" : align === "right" ? "--:" : align === "center" ? ":-:" : "---"
}

/** The delimiter row in the table's pipe style; a single column needs a pipe. */
function delimiterLine(aligns: readonly Align[], leadingPipe: boolean, trailingPipe: boolean): string {
  const leading = leadingPipe || (aligns.length === 1 && !trailingPipe)
  return `${leading ? "| " : ""}${aligns.map(delimiterCell).join(" | ")}${trailingPipe ? " |" : ""}`
}

/** Children of a container, separated by a blank line only where Markdown needs one. */
function childBlocks(node: ProseMirrorNode, profile: MarkdownStyleProfile): string {
  const parts: string[] = []
  node.forEach((child, _offset, index) => {
    const text = generateBlock(child, profile)
    if (index === 0) {
      parts.push(text)
      return
    }
    const previous = node.child(index - 1).type.name
    const tight = previous === "paragraph" && (child.type.name === "bullet_list" || child.type.name === "ordered_list")
    parts.push(tight ? `${profile.lineEnding}${text}` : `${profile.lineEnding}${profile.lineEnding}${text}`)
  })
  return parts.join("")
}

function prefixLines(text: string, prefix: string, lineEnding: string): string {
  return text
    .split(/\r\n|\r|\n/u)
    .map((line) => (line ? `${prefix}${line}` : prefix.trimEnd()))
    .join(lineEnding)
}

/* -------------------------------------------------------------------------- */
/* Inline                                                                      */
/* -------------------------------------------------------------------------- */

const MARK_ORDER: Record<string, number> = {link: 0, strong: 1, em: 2, strikethrough: 3, code: 4}

/**
 * Inline content as Markdown. `inCell` writes a GFM table cell: a row is one
 * line, so breaks become `<br>`, and `|` is escaped in text, code spans and
 * link destinations alike.
 */
function inlineOf(node: ProseMirrorNode, profile: MarkdownStyleProfile, inCell = false): string {
  let out = ""
  let active: Mark[] = []
  let closings: string[] = []
  const cell = (text: string): string => (inCell ? text.replace(/\|/gu, "\\|") : text)

  const closeDownTo = (keep: number): void => {
    for (let index = active.length - 1; index >= keep; index -= 1) out += closings[index]
    active = active.slice(0, keep)
    closings = closings.slice(0, keep)
  }

  const children: ProseMirrorNode[] = []
  node.forEach((child) => children.push(child))
  const marksOf = spannedMarks(children)
  // Adjacent code spans are one run: two fences side by side would merge.
  const sameMark = (left: Mark, right: Mark) => left.eq(right) || (left.type.name === "code" && right.type.name === "code")

  const sharedPrefix = (left: readonly Mark[], right: readonly Mark[]) => {
    let shared = 0
    while (shared < left.length && shared < right.length && sameMark(left[shared], right[shared])) shared += 1
    return shared
  }
  // Whitespace just inside a delimiter stops it flanking (`** a**` is not
  // strong), so it is written outside: before an opening, after a closing.
  let trailing = ""
  // As in the flanking rules, anything but whitespace, punctuation or a
  // symbol is a word character. Whole code points: combining marks and
  // astral letters count too.
  const wordChar = (char: string | undefined) => char !== undefined && !/^[\s\p{P}\p{S}]$/u.test(char)
  // The run of `mark` starting at `index` touches a word on either side.
  const intraword = (index: number, mark: Mark): boolean => {
    if (wordChar(/[\s\S]$/u.exec(out)?.[0])) return true
    let end = index
    while (end < children.length && mark.isInSet(marksOf[end])) end += 1
    const next = children[end]
    const first = next?.isText ? next.text!.codePointAt(0) : undefined
    return first !== undefined && wordChar(String.fromCodePoint(first))
  }

  children.forEach((child, index) => {
    const text = child.text ?? ""
    const marks = marksOf[index]
    const shared = sharedPrefix(active, marks)
    closeDownTo(shared)
    out += trailing
    trailing = ""
    const code = marks.some((mark) => mark.type.name === "code")
    const [, lead, core, trail] = child.isText && !code && text.trim() ? /^(\s*)([\s\S]*?)(\s*)$/u.exec(text)! : ["", "", text, ""]
    const flanks = (list: readonly Mark[]) => list.some((mark) => FLANKING.has(mark.type.name))
    const opens = flanks(marks.slice(shared))
    const closes = flanks(marks.slice(sharedPrefix(marks, marksOf[index + 1] ?? [])))
    // At a line start that whitespace would be indentation, even indented code.
    if (opens && out !== "" && !out.endsWith("\n")) out += lead
    for (const mark of marks.slice(shared)) {
      const fence = mark.type.name === "code" ? codeFence(mark, codeRun(children, index)) : null
      let opening = fence ? fence.opening : openingOf(mark, profile)
      // `_` never opens or closes inside a word (`a_b_c` is literal); `*` does.
      if (!fence && opening.startsWith("_") && intraword(index, mark)) opening = opening.replaceAll("_", "*")
      out += opening
      active.push(mark)
      closings.push(fence ? fence.closing : mark.type.name === "strong" || mark.type.name === "em" ? opening : closingOf(mark, profile, inCell))
    }

    if (child.type.name === "hard_break") out += breakOf(String(child.attrs.spelling), profile, inCell)
    else if (child.type.name === "inline_verbatim") out += child.attrs.raw
    else if (code) out += cell(text)
    else out += cell(escapeText(`${opens ? "" : lead}${core}${closes ? "" : trail}`, inCell))
    if (closes) trailing = trail
  })

  closeDownTo(0)
  return out + trailing
}

function sortedMarks(node: ProseMirrorNode): Mark[] {
  return [...node.marks].sort((left, right) => (MARK_ORDER[left.type.name] ?? 9) - (MARK_ORDER[right.type.name] ?? 9))
}

const FLANKING = new Set(["strong", "em", "strikethrough"])

/**
 * The marks each child is written inside. Text keeps its own; nothing but
 * text sits inside code, whose span cannot hold a break or raw HTML. Links
 * have no flanking rules, so every node keeps its own link.
 *
 * Emphasis and strikethrough delimiters only work beside non-whitespace, so a
 * break or a whitespace-only text node never opens or closes one: it stays
 * inside such a mark only when the nodes on both sides carry it. `**a  \nb**`
 * stays one span, while unbolding `b` writes `**a**  \nb`. A verbatim span (an
 * entity, HTML, an image) starts and ends with punctuation, so a delimiter
 * next to it only flanks where its other side is the paragraph edge or
 * whitespace; there it may open or close a run, as in `**&copy; 2026**`.
 */
function spannedMarks(children: readonly ProseMirrorNode[]): Mark[][] {
  const flanking = children.map((child) => sortedMarks(child).filter((mark) => FLANKING.has(mark.type.name)))
  const within = (list: readonly Mark[], allowed: readonly Mark[]) => {
    let keep = 0
    while (keep < list.length && list[keep].isInSet(allowed)) keep += 1
    return list.slice(0, keep)
  }
  const whitespace = (node: ProseMirrorNode | undefined) => Boolean(node?.isText && !node.text!.trim())
  const restricted = (child: ProseMirrorNode) => !child.isText || whitespace(child)
  const edgeOpen = (child: ProseMirrorNode, neighbour: ProseMirrorNode | undefined, edge: RegExp) => (
    child.type.name === "inline_verbatim" && (!neighbour || (neighbour.isText && edge.test(neighbour.text!)))
  )
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    if (!restricted(child) || edgeOpen(child, children[index - 1], /\s$/u)) continue
    flanking[index] = index > 0 ? within(flanking[index - 1], flanking[index]) : []
  }
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]
    if (!restricted(child) || edgeOpen(child, children[index + 1], /^\s/u)) continue
    flanking[index] = index < children.length - 1 ? within(flanking[index], flanking[index + 1]) : []
  }
  return children.map((child, index) => sortedMarks(child).filter((mark) => (
    FLANKING.has(mark.type.name) ? Boolean(mark.isInSet(flanking[index])) : mark.type.name !== "code" || child.isText
  )))
}

/** The text of the contiguous code-marked text nodes starting at `start`. */
function codeRun(children: readonly ProseMirrorNode[], start: number): string {
  let text = ""
  for (let index = start; index < children.length; index += 1) {
    const child = children[index]
    if (!child.isText || !child.marks.some((mark) => mark.type.name === "code")) break
    text += child.text
  }
  return text
}

function breakOf(spelling: string, profile: MarkdownStyleProfile, inCell: boolean): string {
  // `<br>` is inline HTML: it needs no line ending, in a cell or out of one.
  if (spelling.startsWith("<")) return spelling
  if (inCell) return "<br>"
  return `${spelling}${profile.lineEnding}`
}

/**
 * A code span's fence must outrun any backtick run in the whole span, and a
 * span starting or ending with a backtick needs a space to stay unambiguous.
 */
function codeFence(mark: Mark, text: string): {opening: string; closing: string} {
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length))
  const fence = "`".repeat(Math.max(((mark.attrs.marker as string) || "`").length, longest + 1))
  const pad = /^`|`$/u.test(text) ? " " : ""
  return {opening: `${fence}${pad}`, closing: `${pad}${fence}`}
}

function openingOf(mark: Mark, profile: MarkdownStyleProfile): string {
  switch (mark.type.name) {
    case "strong": return (mark.attrs.marker as string) || profile.strong
    case "em": return (mark.attrs.marker as string) || profile.emphasis
    case "strikethrough": return "~~"
    case "link": return "["
    default: return ""
  }
}

/**
 * Link destinations and titles hold their source bytes, escapes included, so
 * only a `"`, cell `|` or unbalanced parenthesis that no backslash escapes yet
 * gets one.
 */
function closingOf(mark: Mark, profile: MarkdownStyleProfile, inCell = false): string {
  if (mark.type.name !== "link") return openingOf(mark, profile)
  const bare = (text: string) => {
    const result = inCell ? text.replace(/(?<!\\)((?:\\\\)*)\|/gu, "$1\\|") : text
    // A trailing lone backslash would escape the closing delimiter.
    return /(?<!\\)(?:\\\\)*\\$/u.test(result) ? `${result}\\` : result
  }
  // Neither part may hold a line break or raw HTML: a blank line would end
  // the link and let the rest parse as HTML, and a cell holds one line.
  const text = inlineTitle(mark.attrs.title)
  const title = text ? ` "${bare(text.replace(/(?<!\\)((?:\\\\)*)"/gu, '$1\\"'))}"` : ""
  const href = String(mark.attrs.href)
  // A pointy destination may hold any parenthesis; a bare one only balanced pairs.
  const destination = /^<[^<>\n\r]*>$/u.test(href) ? href : escapeUnbalancedParens(inlineDestination(href))
  return `](${bare(destination)}${title})`
}

/**
 * CommonMark lets a bare destination hold balanced unescaped parentheses, as
 * in `https://en.wikipedia.org/wiki/Foo_(bar)`. Those keep their bytes; a `)`
 * with no open `(` before it, and a `(` never closed, get a backslash.
 */
export function escapeUnbalancedParens(destination: string): string {
  const chars = [...destination]
  const open: number[] = []
  const escaped = new Set<number>()
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] === "\\") index += 1
    else if (chars[index] === "(") open.push(index)
    else if (chars[index] === ")" && open.pop() === undefined) escaped.add(index)
  }
  open.forEach((index) => escaped.add(index))
  return chars.map((char, index) => (escaped.has(index) ? `\\${char}` : char)).join("")
}

/**
 * Escapes only what would otherwise become structure. Over-escaping is as much
 * a corruption as under-escaping, because these bytes are the document. A cell
 * has no line start that could become a block marker.
 */
function escapeText(text: string, inCell: boolean): string {
  // `&` matters only before something that reads as an entity: `&amp;`, `&#35;`.
  const escaped = text.replace(/([\\`*_[\]<>~])/gu, "\\$1").replace(/&(?=#?\w+;)/gu, "\\&")
  if (inCell) return escaped
  return escaped
    .replace(/^(\s*)([-+])(\s|$)/u, "$1\\$2$3")
    .replace(/^(\s*)(#{1,6})(\s|$)/u, "$1\\$2$3")
    .replace(/^(\s*)(\d+)([.)])(\s|$)/u, "$1$2\\$3$4")
    .replace(/^(\s*)(>)/u, "$1\\$2")
}
