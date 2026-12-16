import {CST, isAlias, isMap, isScalar, parseDocument, visit, type ParsedNode} from "yaml"
import type {Node, Schema} from "prosemirror-model"

interface Span {start: number; end: number}
export interface PropertySource {
  index: number
  raw: string
  key: string
  value: string
  keySpan: Span
  valueSpan: Span
  omittedColon: boolean
}
export interface FrontmatterSource {
  raw: string
  opening: string
  closing: string
  prefix: string
  suffix: string
  flow: boolean
  rootProperties: boolean
  indent: string
  lineEnding: string
  properties: readonly PropertySource[]
}
type FrontmatterInspection = {source: FrontmatterSource; error?: never} | {error: string; source?: never}

export function isFrontmatter(node: Node | null | undefined): boolean {
  return node?.type.name === "table" && node.attrs.frontmatter !== null
}

/** Parse source tokens only. No object conversion or alias expansion is used. */
export function inspectFrontmatter(raw: string): FrontmatterInspection {
  const opening = /^(?:\uFEFF)?(---|\+\+\+)(\r?\n)/u.exec(raw)
  if (opening?.[1] === "+++") return {error: "TOML frontmatter is preserved as source; the grid edits YAML."}
  if (!opening) return {error: "The frontmatter opening delimiter is incomplete."}
  const closing = /^(---|\.\.\.)(?:\r?\n)?$/mu.exec(raw.slice(opening[0].length))
  if (!closing) return {error: "The frontmatter closing delimiter is missing."}
  const body = raw.slice(opening[0].length, opening[0].length + closing.index)
  if (closing.index + closing[0].length !== raw.length - opening[0].length) {
    return {error: "A frontmatter delimiter cannot appear inside a property value."}
  }
  const parsed = parseMetadata(body)
  if (parsed.error) return {error: parsed.error}
  const contents = parsed.document!.contents
  if (contents && !isMap(contents)) return {error: "Frontmatter must be a mapping of scalar keys to values."}
  if (contents && contents.items.some(pair => !isScalar(pair.key))) {
    return {error: "Collection and alias keys are preserved as source; the grid requires scalar keys."}
  }
  const token = contents?.srcToken
  const flow = token?.type === "flow-collection"
  const pairs = contents?.items ?? []
  const properties: PropertySource[] = []
  let first = body.length
  let last = 0
  for (const [index, pair] of pairs.entries()) {
    const item = pair.srcToken
    const keyRange = pair.key?.range
    if (!item || !keyRange || !item.sep) return {error: "This mapping's source syntax cannot be represented safely in the grid."}
    const rawPair = CST.stringify(item)
    const start = item.start[0]?.offset ?? item.key?.offset ?? keyRange[0]
    let leading = 0
    // A flow item's comma belongs to the root mapping, not the property.
    if (flow && item.start[0]?.type === "comma") leading = item.start[0].source.length
    let pairStart = start + leading
    if (!flow) {
      const lineStart = body.lastIndexOf("\n", pairStart - 1) + 1
      if (/^[ \t]*$/u.test(body.slice(lineStart, pairStart))) pairStart = lineStart
    }
    const keyStart = propertyStart(item.start, keyRange[0])
    const colon = item.sep.find(token => token.type === "map-value-ind")
    if (!colon && !flow && !item.start.some(token => token.type === "explicit-key-ind")) return {error: "Properties without a ':' separator are preserved as source."}
    const afterColon = colon ? colon.offset + colon.source.length : keyRange[1]
    const valueStart = colon ? afterColon + (/^[ \t]*/u.exec(body.slice(afterColon))?.[0].length ?? 0) : afterColon
    const valueEnd = pair.value?.range?.[1] ?? valueStart
    const property: PropertySource = {
      index,
      raw: body.slice(pairStart, start + rawPair.length),
      key: body.slice(keyStart, keyRange[1]),
      value: body.slice(valueStart, Math.max(valueStart, valueEnd)),
      keySpan: {start: keyStart - pairStart, end: keyRange[1] - pairStart},
      valueSpan: {start: valueStart - pairStart, end: Math.max(valueStart, valueEnd) - pairStart},
      omittedColon: !colon,
    }
    properties.push(property)
    first = Math.min(first, pairStart)
    last = Math.max(last, start + rawPair.length)
  }
  // Empty maps still retain their braces, tags, comments and whitespace.
  if (pairs.length === 0 && flow && token?.type === "flow-collection") {
    first = token.start.offset + token.start.source.length
    last = token.end.find(token => token.type === "flow-map-end")?.offset ?? first
  }
  if (pairs.length === 0 && !flow) first = last = body.length
  return {source: {
    raw, opening: opening[0], closing: closing[0], prefix: body.slice(0, first), suffix: body.slice(last), flow,
    rootProperties: !!(contents?.tag || contents?.anchor),
    indent: token?.type === "block-map" ? " ".repeat(token.indent) : "",
    lineEnding: opening[2], properties,
  }}
}

function propertyStart(tokens: readonly CST.SourceToken[], fallback: number): number {
  return tokens.find(token => token.type === "tag" || token.type === "anchor")?.offset ?? fallback
}

function scalarKeysEqual(left: ParsedNode, right: ParsedNode): boolean {
  if (!isScalar(left) || !isScalar(right)) return false
  const leftTag = scalarTag(left)
  if (leftTag !== scalarTag(right) || typeof left.value !== typeof right.value) return false
  if (leftTag === "tag:yaml.org,2002:float") return floatKeyIdentity(left.source ?? "") === floatKeyIdentity(right.source ?? "")
  return left.value === right.value
}

function scalarTag(node: {tag?: string; value: unknown}): string {
  if (node.tag) return node.tag
  const types: Record<string, string> = {bigint: "int", number: "float", boolean: "bool", string: "str"}
  return `tag:yaml.org,2002:${node.value === null ? "null" : types[typeof node.value] ?? "str"}`
}

/** Decimal key identity must not pass through IEEE precision or overflow. */
function floatKeyIdentity(source: string): string {
  const special = /^([+-]?)\.(inf|nan)$/iu.exec(source)
  if (special) return special[2].toLowerCase() === "nan" ? ".nan" : `${special[1] === "-" ? "-" : ""}.inf`
  const numeric = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/iu.exec(source)
  if (!numeric || !(numeric[2] || numeric[3])) return source
  const fraction = numeric[3] ?? ""
  const digits = (numeric[2] + fraction).replace(/^0+/u, "")
  if (!digits) return "0"
  const coefficient = digits.replace(/0+$/u, "")
  const exponent = BigInt(numeric[4] ?? "0") - BigInt(fraction.length) + BigInt(digits.length - coefficient.length)
  return `${numeric[1] === "-" ? "-" : ""}${coefficient}e${exponent}`
}

function parseMetadata(body: string) {
  try {
    const document = parseDocument(body, {
      version: "1.2", schema: "core", keepSourceTokens: true, intAsBigInt: true,
      resolveKnownTags: false, uniqueKeys: scalarKeysEqual, logLevel: "silent",
    })
    if (document.errors.length) return {error: document.errors[0].message}
    let error = ""
    visit(document, (_key, node) => {
      if (isAlias(node) && !node.resolve(document)) error ||= `Alias *${node.source} needs an anchor defined before it.`
    })
    return error ? {error} : {document}
  } catch (error) {
    return {error: error instanceof Error ? error.message : "Could not parse this YAML safely."}
  }
}

export function frontmatterNode(raw: string, schema: Schema): Node {
  const inspected = inspectFrontmatter(raw)
  if (!inspected.source) return schema.nodes.source_atom.create({kind: "frontmatter", raw, error: inspected.error})
  const source = inspected.source
  const cell = (text: string, header = false) => (header ? schema.nodes.frontmatter_header : schema.nodes.frontmatter_cell)
    .create(null, text ? schema.text(text) : null)
  const header = schema.nodes.table_row.create(null, [cell("Key", true), cell("Value", true)])
  const rows = source.properties.map(property => schema.nodes.table_row.create({frontmatterPair: property}, [cell(property.key), cell(property.value)]))
  return schema.nodes.table.create({frontmatter: source, lineEnding: source.lineEnding}, [header, ...rows])
}

/** Current cells are authoritative, including syntax the user is still typing. */
export function frontmatterText(table: Node): string {
  const source = table.attrs.frontmatter as FrontmatterSource
  const rows: Node[] = []
  table.forEach((row, _offset, index) => {if (index > 0) rows.push(row)})
  if (rows.length === source.properties.length && rows.every((row, index) => {
    const pair = row.attrs.frontmatterPair as PropertySource | null
    return pair?.index === index && row.child(0).textContent === pair.key && row.child(1).textContent === pair.value
  })) return source.raw
  const properties = rows.map(row => renderProperty(row, source))
  let body = source.prefix
  if (!source.flow && rows.length === 0 && source.rootProperties) body += "{}" + source.lineEnding
  if (source.flow) body += properties.join(",")
  else for (const [index, property] of properties.entries()) {
    if (index > 0 && body && !body.endsWith("\n")) body += source.lineEnding
    body += property
  }
  if (!source.flow && body && !body.endsWith("\n")) body += source.lineEnding
  body += source.flow && rows.length === 0 ? source.suffix.replace(/^[ \t]*,/u, "") : source.suffix
  return source.opening + body + source.closing
}

function renderProperty(row: Node, source: FrontmatterSource): string {
  const key = row.child(0).textContent
  const value = row.child(1).textContent
  const pair = row.attrs.frontmatterPair as PropertySource | null
  if (!pair) return `${source.flow ? " " : source.indent}${withEndings(key, source.lineEnding)}: ${withEndings(value, source.lineEnding)}${source.flow ? "" : source.lineEnding}`
  if (key === pair.key && value === pair.value) return pair.raw
  const renderedKey = key === pair.key ? key : preserveValueEndings(key, pair.key, source.lineEnding)
  let renderedValue = value === pair.value ? value : preserveValueEndings(value, pair.value, source.lineEnding)
  if (pair.omittedColon && !source.flow && renderedValue) {
    const originalKey = pair.raw.slice(0, pair.keySpan.start) + renderedKey + pair.raw.slice(pair.keySpan.end)
    const keyLine = originalKey.endsWith("\n") ? originalKey : originalKey + source.lineEnding
    const colon = source.indent + ":" + (/^[\r\n]/u.test(renderedValue) ? "" : " ")
    return keyLine + colon + renderedValue + (renderedValue.endsWith("\n") ? "" : source.lineEnding)
  }
  let after = pair.raw.slice(pair.valueSpan.end)
  if (renderedValue && /^#/u.test(after)) after = " " + after
  // Keep a former inline comment on the value's header, rather than making it
  // literal block-string content when an inline value becomes multiline.
  const firstLine = renderedValue.split(/\r?\n/u)[0]
  const blockHeader = /^[ \t]*(?:(?:![^\s]+|&[^\s]+)[ \t]+)*[|>][1-9+-]{0,2}[ \t]*(?:#.*)?$/u.test(firstLine)
  if (value !== pair.value && renderedValue.includes("\n") && (blockHeader || /^[\r\n]/u.test(renderedValue))) {
    const comment = /^([ \t]+#[^\r\n]*)(\r?\n|$)/u.exec(after)
    if (comment) {
      const newline = renderedValue.indexOf("\n")
      const lineEnd = newline > 0 && renderedValue[newline - 1] === "\r" ? newline - 1 : newline
      renderedValue = renderedValue.slice(0, lineEnd) + comment[1] + renderedValue.slice(lineEnd)
      after = after.slice(comment[1].length)
    }
  }
  if (!source.flow && renderedValue.endsWith("\n") && /^\r?\n/u.test(after)) after = after.replace(/^\r?\n/u, "")
  if (!source.flow && pair.value.endsWith("\n") && !renderedValue.endsWith("\n") && !/^\r?\n/u.test(after)) after = source.lineEnding + after
  let separator = pair.raw.slice(pair.keySpan.end, pair.valueSpan.start)
  if (pair.omittedColon && renderedValue) separator = ": "
  if (renderedValue && !/^[\r\n]/u.test(renderedValue) && separator.endsWith(":")) separator += " "
  return pair.raw.slice(0, pair.keySpan.start) + renderedKey + separator + renderedValue + after
}

function withEndings(value: string, ending: string): string {
  return value.replace(/\r?\n/gu, ending)
}

function preserveValueEndings(value: string, original: string, fallback: string): string {
  const endings = [...original.matchAll(/\r?\n/gu)].map(match => match[0])
  const count = [...value.matchAll(/\r?\n/gu)].length
  if (endings.length !== count) return withEndings(value, endings[0] ?? fallback)
  let index = 0
  return value.replace(/\r?\n/gu, () => endings[index++] ?? fallback)
}

export function frontmatterError(table: Node): string | null {
  for (let row = 1; row < table.childCount; row += 1) {
    if (!table.child(row).attrs.frontmatterPair && !table.child(row).child(0).textContent.trim()) return "Enter a key for the new property, or undo the added row."
  }
  const source = frontmatterText(table)
  const inspected = inspectFrontmatter(source)
  if (!inspected.source) return inspected.error
  if (inspected.source.properties.length !== table.childCount - 1) return "Each row must contain exactly one YAML property. Indent nested values inside the Value cell."
  return null
}

export function assertFrontmatterCanSave(doc: Node): void {
  doc.descendants(node => {
    if (!isFrontmatter(node)) return true
    const error = frontmatterError(node)
    if (error) throw new Error(`Frontmatter is not ready to save: ${error}`)
    return false
  })
}
