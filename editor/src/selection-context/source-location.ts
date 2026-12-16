import type {Node as ProseMirrorNode} from "prosemirror-model"
import type {SerializeResult} from "../editor/serialize.js"
import type {SelectionSourceLocation, SourceCoordinate} from "./types.js"

const coordinateSystem = "one-based-unicode-codepoints-end-exclusive" as const

/** Positions are derived from the actual emitted blocks, never a global text search. */
export function selectionSourceContext(doc: ProseMirrorNode, serialized: SerializeResult, from: number, to: number): {
  sourceLocation: SelectionSourceLocation; sectionHeading: string | null
} {
  let sectionHeading: string | null = null
  doc.descendants((node, position) => {
    if (position <= from && node.type.name === "heading") sectionHeading = node.textContent
    return position <= from
  })
  const unavailable: SelectionSourceLocation = {precision: "unavailable", start: null, end: null, coordinateSystem}
  if (from < 0 || from >= to || to > doc.content.size) return {sourceLocation: unavailable, sectionHeading}
  const blocks = serialized.blocks.filter(block => from < block.to && to > block.from)
  if (!blocks.length) return {sourceLocation: unavailable, sectionHeading}
  let start = blocks[0].start
  let end = blocks[blocks.length - 1].end
  let precision: "exact" | "block" = "block"
  if (blocks.length === 1) {
    const block = blocks[0]
    const node = doc.child(block.index)
    const body = serialized.source.slice(block.start, block.end)
    const literal = literalContent(node, body)
    const contentFrom = from - block.from - 1
    const contentTo = to - block.from - 1
    if (literal && contentFrom >= 0 && contentTo <= node.content.size) {
      start = block.start + literal.start + contentFrom
      end = block.start + literal.start + contentTo
      precision = "exact"
    }
  }
  return {sectionHeading, sourceLocation: {precision, start: coordinateAt(serialized.source, start), end: coordinateAt(serialized.source, end), coordinateSystem}}
}

function literalContent(node: ProseMirrorNode, body: string): {start: number; text: string} | null {
  let plain = true
  node.forEach(child => {if (!child.isText || child.marks.length) plain = false})
  if (node.type.name === "paragraph" && plain && body === node.textContent) return {start: 0, text: body}
  if (node.type.name !== "code_block") return null
  const opening = /^(?:`{3,}|~{3,})[^\r\n]*(?:\r\n|\n|\r)/u.exec(body)
  const closing = /(?:\n|\r)(?:`{3,}|~{3,})[ \t]*$/u.exec(body)
  if (!opening || !closing || closing.index < opening[0].length) return null
  const text = body.slice(opening[0].length, closing.index)
  return text === node.textContent ? {start: opening[0].length, text} : null
}

function coordinateAt(source: string, offset: number): SourceCoordinate {
  const before = source.slice(0, offset)
  const lines = before.split(/\r\n|\r|\n/u)
  return {line: lines.length, column: [...lines[lines.length - 1]].length + 1}
}

export async function sourceSnapshotHash(source: string): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("Selection context hashing is unavailable in this app. Reopen the document in a supported app window.")
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("")
}
