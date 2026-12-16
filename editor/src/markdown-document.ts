import {GFM, parser as commonMarkParser} from "@lezer/markdown"
import type {SyntaxNode, Tree} from "@lezer/common"

export type BlockKind =
  | "frontmatter"
  | "heading"
  | "paragraph"
  | "blockquote"
  | "bullet-list"
  | "ordered-list"
  | "fenced-code"
  | "indented-code"
  | "horizontal-rule"
  | "table"
  | "html"
  | "comment"
  | "reference-definition"
  | "plugin"
  | "opaque"

export type Dialect = "commonmark" | "gfm"

export interface Range {
  start: number
  end: number
}

export interface BlockSyntax {
  headingStyle?: "atx" | "setext"
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6
  marker?: string
  fenceChar?: "`" | "~"
  fenceLength?: number
  fenceInfo?: string
  listMarker?: string
  orderedDelimiter?: "." | ")"
  taskList?: boolean
  lineEnding?: "lf" | "crlf" | "cr" | "none"
}

export interface Block {
  id: string
  kind: BlockKind
  sourceRange: Range
  nodeRange: Range
  locked: boolean
  syntax: BlockSyntax
  /** A stable-enough semantic identity used to reuse ids after reparsing. */
  fingerprint: string
}

export type PluginBlockState = "known" | "unknown" | "incomplete" | "invalid"

export interface MarkdownBlockPlugin<Model = unknown> {
  id: string
  contentMode: "opaque" | "markdown"
  parseBody(source: string): Model
}

export interface PluginBlock extends Block {
  kind: "plugin"
  pluginId: string
  contentMode: "opaque" | "markdown"
  state: PluginBlockState
  openerRange: Range
  bodyRange: Range
  closerRange: Range | null
  rawBody: string
  model?: unknown
  error?: string
}

export interface SourcePatch {
  start: number
  end: number
  insert: string
  intent: "source-edit" | "set-block-type" | "move-block"
}

export interface Transaction {
  before: string
  after: string
  patches: SourcePatch[]
  changedBlockIds: string[]
  revision: number
}

export interface SourceEdit {
  start: number
  end: number
  insert: string
}

export type BlockCommand =
  | {
      type: "set-heading-level"
      blockId: string
      level: 1 | 2 | 3 | 4 | 5 | 6
    }
  | {
      type: "set-block-type"
      blockId: string
      blockType: "heading" | "paragraph"
      level?: 1 | 2 | 3 | 4 | 5 | 6
    }
  | {
      type: "move-block"
      blockId: string
      beforeBlockId?: string | null
    }

export interface MarkdownDocumentOptions {
  dialect?: Dialect
  plugins?: readonly MarkdownBlockPlugin[]
}

interface FrontmatterInfo {
  range: Range
  opener: "---" | "+++"
}

interface InternalBlock extends Block {
  parserName?: string
}

const GFMParser = commonMarkParser.configure(GFM)

export class MarkdownDocument {
  private sourceText: string
  private readonly dialect: Dialect
  private readonly parser: typeof commonMarkParser
  private readonly plugins: ReadonlyMap<string, MarkdownBlockPlugin>
  private syntaxTree: Tree
  private blockTree: Tree
  private parserOffsetMap: number[]
  private frontmatter: FrontmatterInfo | null
  private blockList: InternalBlock[] = []
  private nextId = 1
  private revisionNumber = 0

  private constructor(source: string, options: MarkdownDocumentOptions = {}) {
    this.sourceText = source
    this.dialect = options.dialect ?? "gfm"
    this.parser = this.dialect === "gfm" ? GFMParser : commonMarkParser
    this.plugins = createPluginRegistry(options.plugins ?? [])
    this.frontmatter = findFrontmatter(source)
    this.syntaxTree = this.parser.parse(source)
    const normalized = normalizeForParser(source)
    this.blockTree = this.parser.parse(normalized.text)
    this.parserOffsetMap = normalized.offsetMap
    this.rebuildBlocks([])
  }

  static open(source: string, options: MarkdownDocumentOptions = {}): MarkdownDocument {
    return new MarkdownDocument(source, options)
  }

  get source(): string {
    return this.sourceText
  }

  get revision(): number {
    return this.revisionNumber
  }

  get blocks(): readonly Block[] {
    return this.blockList.map(cloneBlock)
  }

  get pluginBlocks(): readonly PluginBlock[] {
    return this.blockList.filter(isPluginBlock).map((block) => cloneBlock(block) as PluginBlock)
  }

  /** Exposes the Lezer tree for experiments, diagnostics, and future view adapters. */
  get syntax(): Tree {
    return this.syntaxTree
  }

  /**
   * A block id survives a reparse only while its block does. A view holding an
   * id across a structural change needs to ask whether it still exists rather
   * than crash, so lookup and assertion are separate operations.
   */
  findBlock(blockId: string): Block | null {
    const block = this.blockList.find((candidate) => candidate.id === blockId)
    return block ? cloneBlock(block) : null
  }

  getBlock(blockId: string): Block {
    const block = this.findBlock(blockId)
    if (!block) throw new Error(`Unknown block id: ${blockId}`)
    return block
  }

  applySourceEdits(edits: readonly SourceEdit[]): Transaction {
    const patches = edits
      .map((edit) => ({...edit, intent: "source-edit" as const}))
      .sort((a, b) => b.start - a.start)

    validatePatches(this.sourceText, patches)
    const before = this.sourceText
    const changedBlockIds = this.blockList
      .filter((block) => patches.some((patch) => overlaps(block.sourceRange, patch)))
      .map((block) => block.id)

    return this.commit(patches, changedBlockIds)
  }

  /**
   * Removes a block and the blank line that separated it, so deleting a block's
   * last character cannot leave orphan blank lines in the source. Markdown has
   * no syntax for an empty paragraph, so an emptied one has to go.
   */
  removeBlock(blockId: string): Transaction {
    const block = this.getInternalBlock(blockId)
    assertMovable(block)
    const index = this.blockList.indexOf(block)
    const previous = index > 0 ? this.blockList[index - 1] : null
    const next = this.blockList[index + 1] ?? null
    const start = previous ? previous.sourceRange.end : block.sourceRange.start
    const end = previous ? block.sourceRange.end : next ? next.sourceRange.start : block.sourceRange.end
    return this.applyPatchesAsTransaction(
      [{start, end, insert: "", intent: "source-edit"}],
      [block.id],
    )
  }

  apply(command: BlockCommand): Transaction {
    switch (command.type) {
      case "set-heading-level":
        return this.setHeadingLevel(command.blockId, command.level)
      case "set-block-type":
        return this.setBlockType(command)
      case "move-block":
        return this.moveBlock(command.blockId, command.beforeBlockId ?? null)
    }
  }

  setHeadingLevel(
    blockId: string,
    level: 1 | 2 | 3 | 4 | 5 | 6,
  ): Transaction {
    const block = this.getInternalBlock(blockId)
    assertMovable(block)
    if (block.kind !== "heading") {
      throw new Error(`Block ${blockId} is not a heading`)
    }

    const oldLevel = block.syntax.headingLevel
    if (oldLevel === level) return this.noop()

    let patch: SourcePatch
    if (block.syntax.headingStyle === "atx") {
      const marker = atxMarkerRange(this.sourceText, block.nodeRange)
      patch = {
        start: marker.start,
        end: marker.end,
        insert: "#".repeat(level),
        intent: "set-block-type",
      }
    } else if (level <= 2 && block.syntax.headingStyle === "setext") {
      const underline = setextMarkerRange(this.sourceText, block.nodeRange)
      patch = {
        start: underline.start,
        end: underline.end,
        insert: (level === 1 ? "=" : "-").repeat(underline.end - underline.start),
        intent: "set-block-type",
      }
    } else {
      patch = {
        start: block.nodeRange.start,
        end: block.nodeRange.end,
        insert: headingAsAtx(this.sourceText, block, level),
        intent: "set-block-type",
      }
    }

    return this.applyPatchesAsTransaction([patch], [block.id])
  }

  private setBlockType(command: Extract<BlockCommand, {type: "set-block-type"}>): Transaction {
    const block = this.getInternalBlock(command.blockId)
    assertMovable(block)

    if (command.blockType === "heading") {
      if (block.kind === "heading") {
        return this.setHeadingLevel(block.id, command.level ?? block.syntax.headingLevel ?? 1)
      }
      if (block.kind !== "paragraph") {
        throw new Error(`Cannot convert ${block.kind} to a heading in this experiment`)
      }
      const raw = this.sourceText.slice(block.nodeRange.start, block.nodeRange.end)
      if (/[\r\n]/u.test(raw)) {
        throw new Error("Only single-line paragraphs can be converted to headings")
      }
      const level = command.level ?? 1
      const content = raw.replace(/^[ \t]{0,3}/u, "")
      return this.applyPatchesAsTransaction(
        [{
          start: block.nodeRange.start,
          end: block.nodeRange.end,
          insert: `${"#".repeat(level)} ${content}`,
          intent: "set-block-type",
        }],
        [block.id],
      )
    }

    if (block.kind !== "heading") {
      if (block.kind === "paragraph") return this.noop()
      throw new Error(`Cannot convert ${block.kind} to a paragraph in this experiment`)
    }

    let patch: SourcePatch
    if (block.syntax.headingStyle === "atx") {
      const line = this.sourceText.slice(block.nodeRange.start, block.nodeRange.end)
      const match = /^(\s{0,3})#{1,6}([ \t]*)/u.exec(line)
      if (!match) throw new Error("Could not locate ATX heading marker")
      patch = {
        start: block.nodeRange.start,
        end: block.nodeRange.start + match[0].length,
        insert: match[1],
        intent: "set-block-type",
      }
    } else {
      const underline = setextUnderlineRange(this.sourceText, block.nodeRange)
      const removeStart = lineStartAt(this.sourceText, underline.start)
      patch = {
        start: removeStart,
        end: underline.end,
        insert: "",
        intent: "set-block-type",
      }
    }
    return this.applyPatchesAsTransaction([patch], [block.id])
  }

  moveBlock(blockId: string, beforeBlockId: string | null): Transaction {
    const block = this.getInternalBlock(blockId)
    assertMovable(block)
    if (beforeBlockId === blockId) return this.noop()

    const target = beforeBlockId === null ? null : this.getInternalBlock(beforeBlockId)
    if (target) assertMovable(target)

    const movable = this.blockList.filter((candidate) => !candidate.locked)
    if (!movable.some((candidate) => candidate.id === block.id)) {
      throw new Error(`Block ${blockId} is not movable`)
    }
    if (target && !movable.some((candidate) => candidate.id === target.id)) {
      throw new Error(`Destination ${beforeBlockId} is not movable`)
    }

    const order = movable.slice()
    const oldIndex = order.findIndex((candidate) => candidate.id === block.id)
    order.splice(oldIndex, 1)
    const destination = target === null
      ? order.length
      : order.findIndex((candidate) => candidate.id === target.id)
    order.splice(destination < 0 ? order.length : destination, 0, block)

    const first = movable[0]
    const last = movable[movable.length - 1]
    const gaps = movable.slice(0, -1).map((current, index) =>
      this.sourceText.slice(current.sourceRange.end, movable[index + 1].sourceRange.start),
    )
    const newBody = order
      .map((candidate) => this.sourceText.slice(candidate.sourceRange.start, candidate.sourceRange.end))
      .map((text, index) => index < gaps.length ? `${text}${gaps[index]}` : text)
      .join("")
    const bodyStart = first.sourceRange.start
    const bodyEnd = last.sourceRange.end
    const oldBody = this.sourceText.slice(bodyStart, bodyEnd)
    if (newBody === oldBody) return this.noop()

    const patch = {
      ...singleReplacement(bodyStart, bodyEnd, oldBody, newBody),
      intent: "move-block" as const,
    }
    return this.applyPatchesAsTransaction([patch], [block.id, ...(target ? [target.id] : [])])
  }

  private getInternalBlock(blockId: string): InternalBlock {
    const block = this.blockList.find((candidate) => candidate.id === blockId)
    if (!block) throw new Error(`Unknown block id: ${blockId}`)
    return block
  }

  private applyPatchesAsTransaction(
    patches: readonly SourcePatch[],
    changedBlockIds: readonly string[],
  ): Transaction {
    validatePatches(this.sourceText, patches)
    return this.commit(patches, [...changedBlockIds])
  }

  private commit(
    patches: readonly SourcePatch[],
    changedBlockIds: readonly string[],
  ): Transaction {
    const before = this.sourceText
    const after = applyPatches(before, patches)
    const oldBlocks = this.blockList
    this.sourceText = after
    this.frontmatter = findFrontmatter(after)
    this.syntaxTree = this.parser.parse(after)
    const normalized = normalizeForParser(after)
    this.blockTree = this.parser.parse(normalized.text)
    this.parserOffsetMap = normalized.offsetMap
    this.revisionNumber += 1
    this.rebuildBlocks(oldBlocks)

    const changed = new Set(changedBlockIds)
    for (const block of this.blockList) {
      if (patches.some((patch) => overlaps(block.sourceRange, patch))) changed.add(block.id)
    }
    return {
      before,
      after,
      patches: patches.map((patch) => ({...patch})),
      changedBlockIds: [...changed],
      revision: this.revisionNumber,
    }
  }

  private noop(): Transaction {
    return {
      before: this.sourceText,
      after: this.sourceText,
      patches: [],
      changedBlockIds: [],
      revision: this.revisionNumber,
    }
  }

  private rebuildBlocks(previous: readonly InternalBlock[]): void {
    const parsed: InternalBlock[] = []
    if (this.frontmatter) {
      const range = envelopeRange(this.sourceText, this.frontmatter.range)
      parsed.push({
        id: "frontmatter",
        kind: "frontmatter",
        sourceRange: range,
        nodeRange: this.frontmatter.range,
        locked: true,
        syntax: {
          lineEnding: detectLineEnding(this.sourceText, this.frontmatter.range.start, this.frontmatter.range.end),
        },
        fingerprint: `frontmatter:${this.frontmatter.opener}`,
      })
    }

    const cursor = this.blockTree.topNode.cursor()
    if (cursor.firstChild()) {
      do {
        const node = cursor.node
        const block = blockFromNode(this.sourceText, node, this.frontmatter, this.parserOffsetMap, this.plugins)
        if (block) parsed.push(block)
      } while (cursor.nextSibling())
    }

    const previousByFingerprint = new Map<string, InternalBlock[]>()
    for (const oldBlock of previous) {
      if (oldBlock.kind === "frontmatter") continue
      const queue = previousByFingerprint.get(oldBlock.fingerprint) ?? []
      queue.push(oldBlock)
      previousByFingerprint.set(oldBlock.fingerprint, queue)
    }

    const claimedIds = new Set<string>()
    for (const block of parsed) {
      if (block.kind === "frontmatter") continue
      const queue = previousByFingerprint.get(block.fingerprint)
      const prior = queue?.shift()
      if (prior) {
        block.id = prior.id
        claimedIds.add(prior.id)
      }
    }

    const previousContent = previous.filter((block) => block.kind !== "frontmatter")
    const parsedContent = parsed.filter((block) => block.kind !== "frontmatter")
    for (const [index, block] of parsedContent.entries()) {
      if (block.id) continue
      const samePosition = previousContent[index]
      if (samePosition && samePosition.kind === block.kind && !claimedIds.has(samePosition.id)) {
        block.id = samePosition.id
        claimedIds.add(samePosition.id)
        continue
      }
      const nearest = previousContent
        .filter((candidate) => candidate.kind === block.kind && !claimedIds.has(candidate.id))
        .sort((left, right) =>
          Math.abs(left.nodeRange.start - block.nodeRange.start) - Math.abs(right.nodeRange.start - block.nodeRange.start),
        )[0]
      if (nearest) {
        block.id = nearest.id
        claimedIds.add(nearest.id)
      }
    }

    for (const block of parsedContent) {
      if (!block.id) block.id = `b${this.nextId++}`
    }
    this.blockList = parsed
  }
}

function blockFromNode(
  source: string,
  node: SyntaxNode,
  frontmatter: FrontmatterInfo | null,
  offsetMap: readonly number[],
  plugins: ReadonlyMap<string, MarkdownBlockPlugin>,
): InternalBlock | null {
  const mappedNodeRange = mapRange(offsetMap, {start: node.from, end: node.to})
  if (frontmatter && rangesOverlap(mappedNodeRange, frontmatter.range)) return null

  const name = node.type.name
  let kind = classifyNode(name)
  if (!kind) return null
  const nodeRange = mappedNodeRange
  const sourceRange = envelopeRange(source, nodeRange)
  const syntax: BlockSyntax = {
    lineEnding: detectLineEnding(source, node.from, sourceRange.end),
  }

  if (name.startsWith("ATXHeading")) {
    syntax.headingStyle = "atx"
    syntax.headingLevel = Number(name.slice("ATXHeading".length)) as BlockSyntax["headingLevel"]
  } else if (name.startsWith("SetextHeading")) {
    syntax.headingStyle = "setext"
    syntax.headingLevel = Number(name.slice("SetextHeading".length)) as BlockSyntax["headingLevel"]
  }

  if (kind === "fenced-code") {
    const firstLine = source.slice(lineStartAt(source, nodeRange.start), lineEndAt(source, nodeRange.start))
    const match = /^\s{0,3}(`{3,}|~{3,})([^\r\n]*)/u.exec(firstLine)
    if (match) {
      syntax.fenceChar = match[1][0] as "`" | "~"
      syntax.fenceLength = match[1].length
      syntax.fenceInfo = match[2].trim()
    }
  }

  const pluginId = kind === "fenced-code" ? pluginIdFromInfo(syntax.fenceInfo) : null
  if (pluginId && syntax.fenceChar && syntax.fenceLength) kind = "plugin"

  if (kind === "bullet-list" || kind === "ordered-list") {
    const mark = descendantByName(node, "ListMark")
    if (mark) {
      const markRange = mapRange(offsetMap, {start: mark.from, end: mark.to})
      syntax.listMarker = source.slice(markRange.start, markRange.end)
      if (kind === "ordered-list") syntax.orderedDelimiter = syntax.listMarker.endsWith(")") ? ")" : "."
    }
    syntax.taskList = Boolean(descendantByName(node, "TaskMarker"))
  }

  const base: InternalBlock = {
    id: "",
    kind,
    sourceRange,
    nodeRange,
    locked: false,
    syntax,
    fingerprint: fingerprintFor(source, kind, nodeRange),
    parserName: name,
  }

  if (!pluginId || kind !== "plugin" || !syntax.fenceChar || !syntax.fenceLength) return base

  const ranges = pluginFenceRanges(source, nodeRange, syntax.fenceChar, syntax.fenceLength)
  const registered = plugins.get(pluginId)
  const rawBody = source.slice(ranges.bodyRange.start, ranges.bodyRange.end)
  const pluginBlock: InternalBlock & PluginBlock = {
    ...base,
    kind: "plugin",
    pluginId,
    contentMode: registered?.contentMode ?? "opaque",
    state: ranges.closerRange ? registered ? "known" : "unknown" : "incomplete",
    openerRange: ranges.openerRange,
    bodyRange: ranges.bodyRange,
    closerRange: ranges.closerRange,
    rawBody,
    locked: ranges.closerRange === null,
  }

  if (registered && ranges.closerRange) {
    try {
      pluginBlock.model = registered.parseBody(rawBody)
    } catch (error) {
      pluginBlock.state = "invalid"
      pluginBlock.error = error instanceof Error ? error.message : "Plugin payload is invalid"
    }
  }
  return pluginBlock
}

function classifyNode(name: string): BlockKind | null {
  if (/^ATXHeading[1-6]$/u.test(name) || /^SetextHeading[12]$/u.test(name)) return "heading"
  switch (name) {
    case "Paragraph": return "paragraph"
    case "Blockquote": return "blockquote"
    case "BulletList": return "bullet-list"
    case "OrderedList": return "ordered-list"
    case "FencedCode": return "fenced-code"
    // Lezer names indented code `CodeBlock`; `IndentedCode` never matched, so
    // such a block was silently missing from the index entirely.
    case "CodeBlock": return "indented-code"
    case "IndentedCode": return "indented-code"
    case "HorizontalRule": return "horizontal-rule"
    case "Table": return "table"
    case "HTMLBlock": return "html"
    case "CommentBlock": return "comment"
    case "LinkReference": return "reference-definition"
    default: return null
  }
}

const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

function createPluginRegistry(plugins: readonly MarkdownBlockPlugin[]): ReadonlyMap<string, MarkdownBlockPlugin> {
  const registry = new Map<string, MarkdownBlockPlugin>()
  for (const plugin of plugins) {
    if (!PLUGIN_ID_PATTERN.test(plugin.id)) {
      throw new Error(`Invalid plugin id: ${plugin.id}`)
    }
    if (registry.has(plugin.id)) {
      throw new Error(`Duplicate plugin id: ${plugin.id}`)
    }
    registry.set(plugin.id, plugin)
  }
  return registry
}

function pluginIdFromInfo(info: string | undefined): string | null {
  if (!info) return null
  const match = /^md-plugin[ \t]+([A-Za-z0-9][A-Za-z0-9._-]*)[ \t]*$/u.exec(info)
  return match?.[1] ?? null
}

function pluginFenceRanges(
  source: string,
  nodeRange: Range,
  fenceChar: "`" | "~",
  fenceLength: number,
): {openerRange: Range; bodyRange: Range; closerRange: Range | null} {
  const openerStart = lineStartAt(source, nodeRange.start)
  const openerEnd = lineEndAt(source, openerStart)
  let offset = openerEnd

  while (offset < nodeRange.end) {
    const end = lineEndAt(source, offset)
    const line = source.slice(offset, end).replace(/[\r\n]+$/u, "")
    if (isClosingFence(line, fenceChar, fenceLength)) {
      return {
        openerRange: {start: openerStart, end: openerEnd},
        bodyRange: {start: openerEnd, end: offset},
        closerRange: {start: offset, end},
      }
    }
    offset = end
  }

  return {
    openerRange: {start: openerStart, end: openerEnd},
    bodyRange: {start: openerEnd, end: nodeRange.end},
    closerRange: null,
  }
}

function isClosingFence(line: string, fenceChar: "`" | "~", minimumLength: number): boolean {
  const indent = /^[ \t]{0,3}/u.exec(line)?.[0].length ?? 0
  let offset = indent
  while (line[offset] === fenceChar) offset += 1
  return offset - indent >= minimumLength && /^[ \t]*$/u.test(line.slice(offset))
}

function isPluginBlock(block: Block): block is PluginBlock {
  return block.kind === "plugin" && "pluginId" in block
}

function cloneBlock(block: InternalBlock): Block {
  const cloned: Block = {
    ...block,
    sourceRange: {...block.sourceRange},
    nodeRange: {...block.nodeRange},
    syntax: {...block.syntax},
  }
  if (!isPluginBlock(block)) return cloned
  return {
    ...cloned,
    kind: "plugin",
    pluginId: block.pluginId,
    contentMode: block.contentMode,
    state: block.state,
    openerRange: {...block.openerRange},
    bodyRange: {...block.bodyRange},
    closerRange: block.closerRange ? {...block.closerRange} : null,
    rawBody: block.rawBody,
    model: block.model,
    error: block.error,
  } as PluginBlock
}

function findFrontmatter(source: string): FrontmatterInfo | null {
  const bom = source.startsWith("\uFEFF") ? 1 : 0
  const firstEnd = lineEndAt(source, bom)
  const first = source.slice(bom, firstEnd).replace(/[\r\n]+$/u, "")
  if (first !== "---" && first !== "+++") return null

  const opener = first as "---" | "+++"
  let offset = firstEnd
  while (offset < source.length) {
    const end = lineEndAt(source, offset)
    const line = source.slice(offset, end).replace(/[\r\n]+$/u, "")
    const closes = opener === "+++" ? line === "+++" : line === "---" || line === "..."
    if (closes) return {range: {start: bom, end}, opener}
    offset = end
  }

  // Incomplete front matter remains protected through EOF instead of being
  // reinterpreted as an ordinary horizontal rule or paragraph.
  return {range: {start: bom, end: source.length}, opener}
}

function envelopeRange(source: string, range: Range): Range {
  const start = lineStartAt(source, range.start)
  const end = lineEndAt(source, Math.max(range.start, range.end - 1))
  return {start, end}
}

function setextUnderlineRange(source: string, range: Range): Range {
  const firstLineEnd = lineEndAt(source, range.start)
  const underlineStart = firstLineEnd < range.end ? firstLineEnd : range.start
  const underlineEnd = Math.min(range.end, lineEndAt(source, underlineStart))
  return {start: underlineStart, end: underlineEnd}
}

function setextMarkerRange(source: string, range: Range): Range {
  const underlineLineStart = setextUnderlineRange(source, range).start
  const lineEnd = lineEndAt(source, underlineLineStart)
  const line = source.slice(underlineLineStart, lineEnd)
  const match = /^([ \t]*)([=-]+)/u.exec(line)
  if (!match) throw new Error("Could not locate setext heading underline")
  const start = underlineLineStart + match[1].length
  return {start, end: start + match[2].length}
}

function headingAsAtx(source: string, block: Block, level: number): string {
  const raw = source.slice(block.nodeRange.start, block.nodeRange.end)
  const firstLineEnd = lineEndAt(source, block.nodeRange.start)
  const title = source.slice(block.nodeRange.start, firstLineEnd).replace(/^\s{0,3}/u, "").replace(/[\r\n]+$/u, "")
  if (block.syntax.headingStyle === "setext") {
    const underline = setextUnderlineRange(source, block.nodeRange)
    const underlineLine = source.slice(underline.start, underline.end).replace(/[\r\n]+$/u, "")
    const trailing = /([ \t]+)$/u.exec(underlineLine)?.[1] ?? ""
    return `${"#".repeat(level)} ${title}${trailing}`
  }
  return `${"#".repeat(level)} ${raw.replace(/^\s{0,3}#{1,6}[ \t]*/u, "")}`
}

function fingerprintFor(source: string, kind: BlockKind, range: Range): string {
  let text = source.slice(range.start, range.end)
  if (kind === "heading") {
    const firstLineEnd = lineEndAt(source, range.start)
    const firstLine = source.slice(range.start, firstLineEnd)
    text = firstLine
      .replace(/^\s{0,3}#{1,6}[ \t]*/u, "")
      .replace(/[\r\n]+$/u, "")
      .trim()
  } else if (kind === "bullet-list" || kind === "ordered-list") {
    text = text.replace(/^\s*(?:[-+*]|\d+[.)])[ \t]+/u, "")
  }
  return `${kind}:${text}`
}

function descendantByName(node: SyntaxNode, name: string): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === name) return child
    const nested = descendantByName(child, name)
    if (nested) return nested
  }
  return null
}

function assertMovable(block: Block): void {
  if (block.kind === "frontmatter") {
    throw new Error("Front matter is protected and cannot be moved or transformed")
  }
  if (block.locked) throw new Error(`Block ${block.id} is protected and cannot be moved or transformed`)
}

function validatePatches(source: string, patches: readonly Pick<SourcePatch, "start" | "end">[]): void {
  const ascending = [...patches].sort((a, b) => a.start - b.start)
  let previousEnd = 0
  for (const patch of ascending) {
    if (!Number.isInteger(patch.start) || !Number.isInteger(patch.end) || patch.start < 0 || patch.end < patch.start || patch.end > source.length) {
      throw new Error(`Invalid source range ${patch.start}-${patch.end}`)
    }
    if (patch.start < previousEnd) throw new Error("Overlapping source patches are not supported")
    previousEnd = patch.end
  }
}

function applyPatches(source: string, patches: readonly Pick<SourcePatch, "start" | "end" | "insert">[]): string {
  let result = source
  for (const patch of [...patches].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, patch.start) + patch.insert + result.slice(patch.end)
  }
  return result
}

function singleReplacement(start: number, end: number, before: string, after: string): Omit<SourcePatch, "intent"> {
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix++
  return {
    start: start + prefix,
    end: end - suffix,
    insert: after.slice(prefix, after.length - suffix),
  }
}

function overlaps(range: Range, patch: Pick<SourcePatch, "start" | "end">): boolean {
  return range.start < patch.end && patch.start < range.end
}

function rangesOverlap(a: Range, b: Range): boolean {
  return a.start < b.end && b.start < a.end
}

function lineStartAt(source: string, offset: number): number {
  const newline = source.lastIndexOf("\n", Math.max(0, offset - 1))
  return newline < 0 ? 0 : newline + 1
}

function lineEndAt(source: string, offset: number): number {
  const newline = source.indexOf("\n", offset)
  return newline < 0 ? source.length : newline + 1
}

function atxMarkerRange(source: string, range: Range): Range {
  const start = lineStartAt(source, range.start)
  const line = source.slice(start, lineEndAt(source, start))
  const match = /^([ \t]{0,3})(#{1,6})/u.exec(line)
  if (!match) throw new Error("Could not locate ATX heading marker")
  const markerStart = start + match[1].length
  return {start: markerStart, end: markerStart + match[2].length}
}

function detectLineEnding(source: string, start: number, end: number): BlockSyntax["lineEnding"] {
  const sample = source.slice(start, end)
  if (sample.includes("\r\n")) return "crlf"
  if (sample.includes("\n")) return "lf"
  if (sample.includes("\r")) return "cr"
  return "none"
}

function normalizeForParser(source: string): {text: string; offsetMap: number[]} {
  let text = ""
  const offsetMap = [0]
  let index = 0
  while (index < source.length) {
    if (source[index] === "\r") {
      if (source[index + 1] === "\n") {
        text += "\n"
        index += 2
      } else {
        text += "\n"
        index += 1
      }
      offsetMap.push(index)
    } else {
      text += source[index]
      index += 1
      offsetMap.push(index)
    }
  }
  return {text, offsetMap}
}

function mapRange(offsetMap: readonly number[], range: Range): Range {
  const start = offsetMap[Math.min(range.start, offsetMap.length - 1)]
  const end = offsetMap[Math.min(range.end, offsetMap.length - 1)]
  return {start, end}
}
