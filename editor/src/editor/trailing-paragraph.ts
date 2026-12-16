/**
 * An empty paragraph after a final block the cursor cannot leave downward.
 *
 * Enter never exits a code block or a table cell, atoms and thematic breaks hold no caret,
 * so a document ending in one leaves nowhere to type below it. The editor keeps
 * an empty paragraph there instead.
 *
 * Markdown has no spelling for trailing empty paragraphs, so the serializer
 * writes none: the paragraph is editor affordance, not document content, and an
 * untouched file keeps its exact bytes. It becomes content once it has text.
 */

import type {Node as ProseMirrorNode} from "prosemirror-model"
import {exitCode} from "prosemirror-commands"
import {Plugin, TextSelection, type Command} from "prosemirror-state"
import {schema} from "./schema.js"

/**
 * An explicit list rather than "anything but textblocks and containers": the
 * trap comes from keymap behaviour, not from schema flags, and a node type
 * added later should not grow a paragraph until someone decides it traps.
 */
const TRAPPING_TYPES = new Set(["code_block", "source_atom", "plugin_block", "horizontal_rule", "table"])

export function trapsCursor(node: ProseMirrorNode): boolean {
  // Text after an unclosed fence would reopen inside it, so nothing goes there.
  return TRAPPING_TYPES.has(node.type.name) && !incomplete(node)
}

/** An unterminated construct at EOF that would swallow any block written after it. */
export function incomplete(node: ProseMirrorNode): boolean {
  return (node.type.name === "code_block" && node.attrs.closed === false)
    || (node.type.name === "plugin_block" && node.attrs.state === "incomplete")
    || (node.type.name === "source_atom" && node.attrs.kind === "frontmatter" && !/\n(?:---|\.\.\.)\s*$/u.test(node.attrs.raw))
}

/**
 * How many top-level children have a Markdown spelling: every child except
 * trailing empty paragraphs. The first child always counts, because an empty
 * document's lone paragraph carries its whitespace bytes.
 */
export function spelledChildCount(doc: ProseMirrorNode): number {
  let count = doc.childCount
  while (count > 1 && isEmptyParagraph(doc.child(count - 1))) count -= 1
  return count
}

export function trailingParagraphPlugin(): Plugin {
  return new Plugin({
    // The append joins the causing transaction's history event, so undo removes
    // the block and its paragraph together instead of undoing into a trap.
    appendTransaction: (transactions, _previous, state) => {
      const last = state.doc.lastChild
      if (!transactions.some((transaction) => transaction.docChanged) || !last || !trapsCursor(last)) return null
      return state.tr.insert(state.doc.content.size, schema.nodes.paragraph.create())
    },
  })
}

/**
 * Mod-Enter out of a code block. A final block already has its trailing
 * paragraph, so the caret moves there instead of stacking a second empty line.
 * An unclosed fence swallows the key: a block after it would reparse as fence
 * content, and returning false would reach `baseKeymap`'s own exitCode.
 */
export const exitCodeBlock: Command = (state, dispatch) => {
  const {$head} = state.selection
  if ($head.parent.type !== schema.nodes.code_block) return false
  if ($head.parent.attrs.closed === false) return true
  const after = $head.after()
  const next = state.doc.resolve(after).nodeAfter
  if ($head.depth === 1 && next && isEmptyParagraph(next) && next === state.doc.lastChild) {
    dispatch?.(state.tr.setSelection(TextSelection.create(state.doc, after + 1)).scrollIntoView())
    return true
  }
  return exitCode(state, dispatch)
}

function isEmptyParagraph(node: ProseMirrorNode): boolean {
  return node.type === schema.nodes.paragraph && node.childCount === 0
}
