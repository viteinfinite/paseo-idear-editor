/**
 * The ProseMirror schema for source-preserving Markdown.
 *
 * Every node and mark that has more than one legal Markdown spelling carries
 * that spelling as an attribute. A regenerated block therefore reproduces its
 * own syntax — `__strong__` stays `__`, `1)` stays `)` — instead of whatever a
 * serializer would consider canonical. Spellings nobody models here are the
 * ones the style profile has to guess, so the attribute list is the fidelity
 * contract.
 *
 * Anything this schema cannot represent stays a `source_atom`: an isolating
 * node holding the original bytes. That is a deliberate boundary, not a gap.
 */

import OrderedMap from "orderedmap"
import {Schema, type MarkSpec, type NodeSpec, type TagParseRule} from "prosemirror-model"
import {tableNodes} from "prosemirror-tables"
import {copiedByEditor} from "./clipboard-stamp.js"
import {inlineDestination, inlineTitle, renderableHref} from "./link-policy.js"

export type BulletMarker = "-" | "*" | "+"
export type OrderedDelimiter = "." | ")"
export type StrongMarker = "**" | "__"
export type EmphasisMarker = "*" | "_"
export type FenceChar = "`" | "~"
export type Align = "left" | "center" | "right" | null

/** Block kinds carried verbatim, keyed to `Block["kind"]` in the Lezer model. */
export const ATOM_KINDS = [
  "frontmatter",
  "indented-code",
  "html",
  "comment",
  "reference-definition",
  "opaque",
] as const

const nodes = OrderedMap.from<NodeSpec>({
  doc: {content: "block+"},

  paragraph: {
    content: "inline*",
    group: "block",
    parseDOM: [{tag: "p"}],
    toDOM: () => ["p", {class: "rich-block rich-paragraph"}, 0],
  },

  /** Nestable, editable. The `> ` prefix is rebuilt per line on serialization. */
  blockquote: {
    content: "block+",
    group: "block",
    defining: true,
    parseDOM: [{tag: "blockquote"}],
    toDOM: () => ["blockquote", {class: "rich-quote"}, 0],
  },

  heading: {
    attrs: {
      level: {default: 1},
      /** `setext` is only representable for levels 1 and 2; the serializer checks. */
      style: {default: "atx"},
    },
    content: "inline*",
    group: "block",
    defining: true,
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({tag: `h${level}`, attrs: {level}})),
    toDOM: (node) => [`h${node.attrs.level}`, {class: `rich-block rich-heading`}, 0],
  },

  code_block: {
    attrs: {
      info: {default: ""},
      fenceChar: {default: "`"},
      fenceLength: {default: 3},
      closed: {default: true},
    },
    content: "text*",
    marks: "",
    group: "block",
    code: true,
    defining: true,
    whitespace: "pre",
    parseDOM: [{tag: "pre", preserveWhitespace: "full"}],
    toDOM: (node) => ["pre", {class: "rich-block rich-code", "data-info": node.attrs.info}, ["code", 0]],
  },

  horizontal_rule: {
    attrs: {spelling: {default: "---"}},
    group: "block",
    parseDOM: [{tag: "hr"}],
    toDOM: (node) => ["div", {class: "thematic-break", "data-source-spelling": node.attrs.spelling, contenteditable: "false"}, ["hr"]],
  },

  /**
   * Markdown this editor refuses to interpret. `isolating` keeps Backspace in
   * the next block from merging into bytes it cannot regenerate.
   */
  source_atom: {
    attrs: {kind: {default: "opaque"}, raw: {default: ""}, error: {default: ""}},
    group: "block",
    atom: true,
    isolating: true,
    selectable: true,
    // Ahead of code_block's plain `pre` rule. Only the editor's own clipboard
    // keeps `data-atom-kind` (see clipboard.ts), and front matter is not copied.
    parseDOM: [{tag: "pre[data-atom-kind]", priority: 60, getAttrs: (dom) => ({
      kind: (dom as HTMLElement).getAttribute("data-atom-kind"),
      raw: copiedRaw(dom as HTMLElement),
    })}],
    toDOM: (node) => node.attrs.kind === "frontmatter"
      ? ["div", {class: "frontmatter-presence", role: "note", contenteditable: "false"},
        ["span", {class: "lock-icon"}, "\u25c7"], ["span", {}, "Frontmatter preserved and locked"]]
      : ["pre", {class: "source-atom", "data-atom-kind": node.attrs.kind, contenteditable: "false"}, node.attrs.raw],
    leafText: (node) => node.attrs.raw,
  },

  /** A host-registered fenced block. The payload is data; it is never executed. */
  plugin_block: {
    attrs: {
      pluginId: {default: ""},
      raw: {default: ""},
      state: {default: "unknown"},
      fenceChar: {default: "`"},
      fenceLength: {default: 3},
      body: {default: ""},
    },
    group: "block",
    atom: true,
    isolating: true,
    selectable: true,
    // The copied DOM carries the fence as text and the parsed attributes as
    // JSON; only the editor's own clipboard keeps `data-plugin-id`.
    parseDOM: [{tag: "div[data-plugin-id]", priority: 60, getAttrs: (dom) => pluginAttrs(dom as HTMLElement)}],
    toDOM: (node) => ["div", {
      class: "database-plugin",
      "data-plugin-id": node.attrs.pluginId,
      "data-plugin-attrs": JSON.stringify(node.attrs),
      contenteditable: "false",
    }, node.attrs.raw],
    leafText: (node) => node.attrs.raw,
  },

  text: {group: "inline"},

  /**
   * Inline Markdown this editor does not model: images, inline HTML, footnote
   * references. Held as an atom so serialization emits the bytes untouched
   * rather than escaping them into literal text.
   */
  inline_verbatim: {
    attrs: {raw: {default: ""}},
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    parseDOM: [{tag: "span[data-verbatim]", getAttrs: (dom) => ({raw: (dom as HTMLElement).getAttribute("data-verbatim") ?? ""})}],
    toDOM: (node) => ["span", {class: "inline-verbatim", "data-verbatim": node.attrs.raw}, node.attrs.raw],
    leafText: (node) => node.attrs.raw,
  },

  /** `spelling` is `\`, trailing spaces, `""` for a soft break, or a `<br>` variant. */
  hard_break: {
    attrs: {spelling: {default: "  "}},
    group: "inline",
    inline: true,
    selectable: false,
    parseDOM: [{tag: "br"}],
    toDOM: () => ["br"],
    leafText: () => "\n",
  },
})

/**
 * List nodes are declared here rather than through `addListNodes` because each
 * one carries its marker spelling, and items carry their task state.
 */
const listNodes = OrderedMap.from<NodeSpec>({
  bullet_list: {
    attrs: {marker: {default: "-"}},
    content: "list_item+",
    group: "block",
    parseDOM: [{tag: "ul"}],
    toDOM: (node) => ["ul", {class: "rich-list", "data-marker": node.attrs.marker}, 0],
  },
  ordered_list: {
    attrs: {order: {default: 1}, delimiter: {default: "."}},
    content: "list_item+",
    group: "block",
    parseDOM: [{tag: "ol", getAttrs: (dom) => ({
      order: (dom as HTMLElement).hasAttribute("start") ? Number((dom as HTMLElement).getAttribute("start")) : 1,
    })}],
    toDOM: (node) => ["ol", {
      class: "rich-list",
      ...(node.attrs.order === 1 ? {} : {start: node.attrs.order}),
      "data-delimiter": node.attrs.delimiter,
    }, 0],
  },
  list_item: {
    /** `null` means "not a task item"; `false`/`true` are `[ ]`/`[x]`. */
    attrs: {task: {default: null}},
    content: "paragraph block*",
    defining: true,
    parseDOM: [{tag: "li"}],
    toDOM: (node) => node.attrs.task === null
      ? ["li", {class: "rich-item"}, 0]
      : ["li", {class: "rich-item rich-task", "data-task": node.attrs.task ? "checked" : "unchecked"}, 0],
  },
})

const tables = tableNodes({
  tableGroup: "block",
  // GFM cells hold one line of inline content; breaks are written as `<br>`.
  cellContent: "inline*",
  cellAttributes: {
    align: {
      default: null,
      getFromDOM: (dom) => normalizeAlign(dom.style.textAlign || dom.getAttribute("align")),
      setDOMAttr: (value, attrs) => {
        if (value) attrs.style = `${attrs.style ?? ""}text-align: ${value};`
      },
    },
  },
})

/**
 * GFM tables. The table carries the spellings a regenerated row or delimiter
 * needs — outer pipes, the original delimiter row and line ending — as
 * attributes, because an edit in any cell replaces the table node.
 */
const tableSpecs = OrderedMap.from<NodeSpec>({
  table: {
    ...tables.table,
    attrs: {
      leadingPipe: {default: true},
      trailingPipe: {default: true},
      delimiter: {default: null},
      lineEnding: {default: null},
      frontmatter: {default: null},
    },
  },
  table_row: {...tables.table_row, content: "(table_cell | table_header | frontmatter_cell | frontmatter_header)+", attrs: {frontmatterPair: {default: null}}},
  table_header: withoutSpans(tables.table_header),
  table_cell: withoutSpans(tables.table_cell),
})

/** Literal cells precede GFM cells: tableNodeTypes must still default to GFM. */
const frontmatterCells = OrderedMap.from<NodeSpec>({
  frontmatter_cell: {
    ...withoutSpans(tables.table_cell), content: "text*", marks: "", code: true, whitespace: "pre",
    parseDOM: [{tag: "td[data-frontmatter-cell]", priority: 60, preserveWhitespace: "full"}],
    toDOM: () => ["td", {"data-frontmatter-cell": "true"}, 0],
  },
  frontmatter_header: {
    ...withoutSpans(tables.table_header), content: "text*", marks: "", code: true, whitespace: "pre",
    parseDOM: [{tag: "th[data-frontmatter-cell]", priority: 60, preserveWhitespace: "full"}],
    toDOM: () => ["th", {"data-frontmatter-cell": "true"}, 0],
  },
})

/** GFM has no spans: pasted HTML colspan and rowspan become single cells. */
function withoutSpans(spec: NodeSpec): NodeSpec {
  const rules = (spec.parseDOM ?? []) as TagParseRule[]
  return {...spec, parseDOM: rules.map((rule) => ({...rule, getAttrs: (dom: HTMLElement) => {
    const attrs = typeof rule.getAttrs === "function" ? rule.getAttrs(dom) : {}
    return attrs === false ? false : {...attrs, colspan: 1, rowspan: 1, colwidth: null}
  }}))}
}

/**
 * A locked block's source from copied HTML. Parsed raw bytes end with their
 * line ending, but a pasted block is joined by the serializer's own
 * separator, which would leave an extra blank line.
 */
function copiedRaw(dom: HTMLElement): string {
  return (dom.textContent ?? "").replace(/\r?\n$/u, "")
}

/** Plugin block attributes from copied HTML; unknown keys and wrong types are ignored. */
function pluginAttrs(dom: HTMLElement): Record<string, unknown> {
  let copied: Record<string, unknown> = {}
  try {
    const value: unknown = JSON.parse(dom.getAttribute("data-plugin-attrs") ?? "{}")
    if (value && typeof value === "object") copied = value as Record<string, unknown>
  } catch { /* the fence text alone still round-trips */ }
  const text = (key: string, fallback: string) => (typeof copied[key] === "string" ? copied[key] : fallback)
  const count = (key: string, fallback: number) => (typeof copied[key] === "number" ? copied[key] : fallback)
  return {
    pluginId: dom.getAttribute("data-plugin-id") ?? "",
    raw: copiedRaw(dom),
    state: text("state", "unknown"),
    fenceChar: text("fenceChar", "`"),
    fenceLength: count("fenceLength", 3),
    body: text("body", ""),
  }
}

export function normalizeAlign(value: string | null | undefined): Align {
  return value === "left" || value === "center" || value === "right" ? value : null
}

const marks = OrderedMap.from<MarkSpec>({
  /**
   * Order matters: `link` before the emphasis marks keeps `[**a**](x)` nesting
   * stable. The rendered `href` follows the link policy; `data-md-href` keeps
   * the source href, so the editor's own clipboard copies a renderable link
   * losslessly. Either href only becomes a link when the policy renders it;
   * `clipboard.ts` strips `data-md-href` from HTML the editor did not copy.
   */
  link: {
    attrs: {href: {}, title: {default: null}},
    inclusive: false,
    parseDOM: [{tag: "a[href]", getAttrs: (dom) => {
      const element = dom as HTMLElement
      // The editor's own copy keeps the source href as written (even an
      // unrenderable one); any other href must render and fit on one line.
      const source = element.getAttribute("data-md-href")
      const own = source !== null && copiedByEditor(element)
      const rendered = own ? source : renderableHref(source ?? element.getAttribute("href"))
      if (rendered === null) return false
      return {href: own ? rendered : inlineDestination(rendered), title: inlineTitle(element.getAttribute("title"))}
    }}],
    toDOM: (mark) => ["a", {
      href: renderableHref(mark.attrs.href) ?? "#",
      "data-md-href": mark.attrs.href,
      rel: "noopener noreferrer",
      ...(mark.attrs.title ? {title: mark.attrs.title} : {}),
    }, 0],
  },
  strong: {
    attrs: {marker: {default: "**"}},
    parseDOM: [{tag: "strong"}, {tag: "b"}],
    toDOM: () => ["strong", 0],
  },
  em: {
    attrs: {marker: {default: "_"}},
    parseDOM: [{tag: "em"}, {tag: "i"}],
    toDOM: () => ["em", 0],
  },
  strikethrough: {
    parseDOM: [{tag: "s"}, {tag: "del"}],
    toDOM: () => ["s", 0],
  },
  /** Stores the original delimiter run so edited code spans do not normalize it. */
  code: {
    attrs: {marker: {default: "`"}},
    code: true,
    inclusive: false,
    excludes: "_",
    parseDOM: [{tag: "code"}],
    toDOM: () => ["code", 0],
  },
})

export const schema = new Schema({nodes: nodes.append(listNodes).append(frontmatterCells).append(tableSpecs), marks})

export type MarkdownSchema = typeof schema
