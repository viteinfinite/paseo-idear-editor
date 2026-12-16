/**
 * Which hrefs the editor renders as live links.
 *
 * A link is rendered unless it names a scheme other than http, https or
 * mailto. Relative (`b.md`, `../y`), root-relative, fragment and
 * protocol-relative (`//host`, which browsers resolve as http or https)
 * links are allowed; `javascript:`, `data:`, `vbscript:` and the like are
 * not. Browsers ignore ASCII whitespace and control characters inside a
 * scheme, and a Markdown href holds source bytes that may still spell one
 * with entities or backslash escapes, so every such reading is checked.
 */

const SAFE_SCHEMES = new Set(["http", "https", "mailto"])

export function renderableHref(href: unknown): string | null {
  const value = String(href ?? "").trim()
  const readings = [value, value.replace(/\\(.)/gu, "$1"), decodeCharacterReferences(value)]
  for (const reading of readings) {
    const scheme = /^([^/?#]*?):/u.exec(reading.replace(/[\u0000- \u007f]/gu, ""))?.[1]
    if (scheme !== undefined && !SAFE_SCHEMES.has(scheme.toLowerCase())) return null
  }
  return value
}

/**
 * A link destination Markdown can hold on one line. Tabs and line breaks are
 * dropped (URL parsers ignore them); other whitespace, control characters and
 * `<`/`>` are percent-encoded, so a destination can never end the link, the
 * line or the paragraph, or open raw HTML. Safe hrefs are returned unchanged.
 */
export function inlineDestination(href: string): string {
  return href.replace(/[\t\n\r]/gu, "").replace(/[\s\u0000-\u001f\u007f<>]/gu, (char) => encodeURIComponent(char))
}

/** A link title on one line: runs of whitespace become one space; null when nothing is left. */
export function inlineTitle(title: unknown): string | null {
  if (title === null || title === undefined) return null
  const value = String(title).replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim()
  return value || null
}

function decodeCharacterReferences(value: string): string {
  return value
    .replace(/&#x([\da-f]+);?/giu, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16) % 0x110000))
    .replace(/&#(\d+);?/gu, (_match, decimal: string) => String.fromCodePoint(Number(decimal) % 0x110000))
    .replace(/&colon;/giu, ":")
    .replace(/&tab;|&newline;/giu, "")
}
