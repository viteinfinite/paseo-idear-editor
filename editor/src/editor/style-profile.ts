/**
 * Conventions inferred from the open document.
 *
 * The profile is only consulted for content that has no spelling of its own:
 * a brand-new list, a brand-new thematic break. Anything that came from the
 * file carries its own spelling on its node or mark, so the profile can never
 * rewrite an existing choice. Resolution order, per spec 012 requirement 4:
 * explicit setting, nearest structural convention, document-wide dominant
 * convention, application default. This module supplies the last two.
 */

import type {Block, MarkdownDocument} from "../markdown-document.js"
import type {BulletMarker, EmphasisMarker, FenceChar, OrderedDelimiter, StrongMarker} from "./schema.js"

export interface MarkdownStyleProfile {
  bullet: BulletMarker
  orderedDelimiter: OrderedDelimiter
  strong: StrongMarker
  emphasis: EmphasisMarker
  thematicBreak: "---" | "***" | "___"
  headingStyle: "atx" | "setext"
  fenceChar: FenceChar
  fenceLength: number
  lineEnding: "\n" | "\r\n" | "\r"
  /** Whether a regenerated final block must retain the document's final newline. */
  trailingLineEnding: boolean
  /** Bytes between two top-level blocks when the original gap is unknown. */
  blockSeparator: string
}

export const DEFAULT_PROFILE: MarkdownStyleProfile = {
  bullet: "-",
  orderedDelimiter: ".",
  strong: "**",
  emphasis: "_",
  thematicBreak: "---",
  headingStyle: "atx",
  fenceChar: "`",
  fenceLength: 3,
  lineEnding: "\n",
  trailingLineEnding: true,
  blockSeparator: "\n\n",
}

/** Picks the most frequent value, falling back to the default on a tie or no data. */
function dominant<T extends string | number>(values: readonly T[], fallback: T): T {
  const counts = new Map<T, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  let best = fallback
  let bestCount = 0
  for (const [value, count] of counts) {
    // Strictly greater keeps the earliest-seen winner on a tie, which is the
    // document's own first choice rather than map ordering.
    if (count > bestCount) {
      best = value
      bestCount = count
    }
  }
  return best
}

export function inferStyleProfile(document: MarkdownDocument): MarkdownStyleProfile {
  const source = document.source
  const blocks = document.blocks

  const bullets: BulletMarker[] = []
  const delimiters: OrderedDelimiter[] = []
  const thematicBreaks: MarkdownStyleProfile["thematicBreak"][] = []
  const headingStyles: MarkdownStyleProfile["headingStyle"][] = []
  const fenceChars: FenceChar[] = []
  const fenceLengths: number[] = []

  for (const block of blocks) {
    collectBlock(source, block, {bullets, delimiters, thematicBreaks, headingStyles, fenceChars, fenceLengths})
  }

  return {
    bullet: dominant(bullets, DEFAULT_PROFILE.bullet),
    orderedDelimiter: dominant(delimiters, DEFAULT_PROFILE.orderedDelimiter),
    strong: dominantInline(source, /(?<!\\)(\*\*|__)(?=\S)/gu, ["**", "__"], DEFAULT_PROFILE.strong),
    emphasis: dominantInline(source, /(?<![\\*_])(\*|_)(?=[^\s*_])/gu, ["*", "_"], DEFAULT_PROFILE.emphasis),
    thematicBreak: dominant(thematicBreaks, DEFAULT_PROFILE.thematicBreak),
    headingStyle: dominant(headingStyles, DEFAULT_PROFILE.headingStyle),
    fenceChar: dominant(fenceChars, DEFAULT_PROFILE.fenceChar),
    fenceLength: dominant(fenceLengths, DEFAULT_PROFILE.fenceLength),
    lineEnding: inferLineEnding(source),
    trailingLineEnding: /(?:\r\n|\r|\n)$/u.test(source),
    blockSeparator: inferBlockSeparator(source, blocks),
  }
}

interface Collected {
  bullets: BulletMarker[]
  delimiters: OrderedDelimiter[]
  thematicBreaks: MarkdownStyleProfile["thematicBreak"][]
  headingStyles: MarkdownStyleProfile["headingStyle"][]
  fenceChars: FenceChar[]
  fenceLengths: number[]
}

function collectBlock(source: string, block: Block, into: Collected): void {
  if (block.kind === "bullet-list") {
    // The block's own marker plus every nested item's marker: a list block can
    // span several lines, and only the lines tell us what the document prefers.
    for (const marker of source.slice(block.nodeRange.start, block.nodeRange.end).matchAll(/^[ \t]*([-+*])[ \t]/gmu)) {
      into.bullets.push(marker[1] as BulletMarker)
    }
    return
  }
  if (block.kind === "ordered-list") {
    for (const marker of source.slice(block.nodeRange.start, block.nodeRange.end).matchAll(/^[ \t]*\d+([.)])[ \t]/gmu)) {
      into.delimiters.push(marker[1] as OrderedDelimiter)
    }
    return
  }
  if (block.kind === "horizontal-rule") {
    const raw = source.slice(block.nodeRange.start, block.nodeRange.end).trim()
    const char = raw[0]
    if (char === "-") into.thematicBreaks.push("---")
    else if (char === "*") into.thematicBreaks.push("***")
    else if (char === "_") into.thematicBreaks.push("___")
    return
  }
  if (block.kind === "heading" && block.syntax.headingStyle) {
    into.headingStyles.push(block.syntax.headingStyle)
    return
  }
  if (block.kind === "fenced-code" || block.kind === "plugin") {
    if (block.syntax.fenceChar) into.fenceChars.push(block.syntax.fenceChar)
    if (block.syntax.fenceLength) into.fenceLengths.push(block.syntax.fenceLength)
  }
}

/**
 * Inline delimiters are not indexed by the block model, so they are counted
 * from the source. Opening delimiters only: a run followed by non-space.
 */
function dominantInline<T extends string>(source: string, pattern: RegExp, allowed: readonly T[], fallback: T): T {
  const found: T[] = []
  for (const match of source.matchAll(pattern)) {
    const value = match[1] as T
    if (allowed.includes(value)) found.push(value)
  }
  return dominant(found, fallback)
}

function inferLineEnding(source: string): MarkdownStyleProfile["lineEnding"] {
  const crlf = (source.match(/\r\n/gu) ?? []).length
  if (crlf > 0) {
    const lf = (source.match(/(?<!\r)\n/gu) ?? []).length
    return crlf >= lf ? "\r\n" : "\n"
  }
  return source.includes("\r") ? "\r" : "\n"
}

/**
 * Where a block's own bytes stop and its separator starts.
 *
 * `Block.sourceRange` ends after the block's line ending, but a regenerated
 * block produces no line ending of its own. Counting the line ending as part of
 * the gap makes clean and regenerated blocks interchangeable.
 */
export function blockBodyEnd(source: string, end: number): number {
  if (source.slice(end - 2, end) === "\r\n") return end - 2
  if (end > 0 && (source[end - 1] === "\n" || source[end - 1] === "\r")) return end - 1
  return end
}

/** The most common byte run between adjacent top-level blocks. */
function inferBlockSeparator(source: string, blocks: readonly Block[]): string {
  const gaps: string[] = []
  for (let index = 0; index + 1 < blocks.length; index += 1) {
    const bodyEnd = blockBodyEnd(source, blocks[index].sourceRange.end)
    gaps.push(source.slice(bodyEnd, blocks[index + 1].sourceRange.start))
  }
  const ending = inferLineEnding(source)
  return dominant(gaps, `${ending}${ending}`)
}
