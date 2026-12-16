import {DOMSerializer, type DOMOutputSpec, type Schema} from "prosemirror-model"
import {Plugin} from "prosemirror-state"
import {CLIPBOARD_STAMP, copiedByEditor, stampClipboardElement} from "./clipboard-stamp.js"
import {renderableHref} from "./link-policy.js"
import {flattenCellHTML} from "./table/paste.js"
import {isFrontmatter} from "./frontmatter/source.js"

/**
 * Attributes that carry Markdown source bytes into a paste: a link's source
 * href, a verbatim inline span, a locked block's kind and a plugin block's id.
 * Only the editor's own clipboard may set them. Other HTML could otherwise
 * write `javascript:` links or raw HTML (`<img onerror>`) into the saved file.
 */
const SOURCE_ATTRIBUTES = ["data-md-href", "data-verbatim", "data-atom-kind", "data-plugin-id", "data-plugin-attrs"]
const SOURCE_SELECTOR = SOURCE_ATTRIBUTES.map((name) => `[${name}]`).join(",")

/** Serializes copies as usual, stamping the elements that carry source bytes. */
class StampingSerializer extends DOMSerializer {
  override serializeFragment(...args: Parameters<DOMSerializer["serializeFragment"]>): HTMLElement | DocumentFragment {
    const out = super.serializeFragment(...args)
    out.querySelectorAll(SOURCE_SELECTOR).forEach(stampClipboardElement)
    return out
  }
}

/**
 * Pasted HTML without this session's stamp loses its source attributes: a
 * verbatim span becomes its visible text, a link falls back to its rendered
 * href, and locked or plugin blocks parse as ordinary HTML. Stamps stay on
 * for the link rule. Cell content is then flattened so multi-paragraph cells
 * do not split the table.
 */
export function sanitizePastedHTML(html: string, document: Document): string {
  const template = document.createElement("template")
  template.innerHTML = html
  const root = template.content
  root.querySelectorAll(SOURCE_SELECTOR).forEach((element) => {
    if (copiedByEditor(element)) return
    if (element.hasAttribute("data-verbatim")) return element.replaceWith(document.createTextNode(element.textContent ?? ""))
    // An unrenderable source href was rendered as `#`: keep the text, not a link to `#`.
    const source = element.getAttribute("data-md-href")
    if (source !== null && renderableHref(source) === null) element.removeAttribute("href")
    SOURCE_ATTRIBUTES.forEach((name) => element.removeAttribute(name))
  })
  // A forged stamp is inert: it only vouches when it matches this session's.
  root.querySelectorAll(`[${CLIPBOARD_STAMP}]`).forEach((element) => {
    if (!copiedByEditor(element)) element.removeAttribute(CLIPBOARD_STAMP)
  })
  flattenCellHTML(root)
  return template.innerHTML
}

export function clipboardPolicy(schema: Schema): Plugin {
  const base = DOMSerializer.fromSchema(schema)
  // Front matter is only valid at the top of a file, so it is not copied as HTML.
  const nodes: DOMSerializer["nodes"] = {...base.nodes, source_atom: (node) => (
    node.attrs.kind === "frontmatter" ? document.createTextNode("") as unknown as DOMOutputSpec : base.nodes.source_atom!(node)
  ), table: (node) => isFrontmatter(node)
    ? document.createTextNode("") as unknown as DOMOutputSpec
    : base.nodes.table!(node)}
  return new Plugin({
    props: {
      clipboardSerializer: new StampingSerializer(nodes, base.marks),
      transformPastedHTML: (html) => sanitizePastedHTML(html, document),
    },
  })
}
