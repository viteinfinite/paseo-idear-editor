import type {Mark, MarkType, NodeType} from "prosemirror-model"
import {Selection, type Command, type EditorState, type Plugin, type SelectionBookmark, type Transaction} from "prosemirror-state"
import {toggleMark} from "prosemirror-commands"
import {keymap} from "prosemirror-keymap"
import {liftListItem, sinkListItem, splitListItem, wrapInList} from "prosemirror-schema-list"
import {isCell} from "./table/cells.js"
import {selectionInFrontmatter} from "./frontmatter/editing.js"

export type InlineMarkName = "strong" | "em" | "strikethrough" | "code"
export type BlockTypeName = "paragraph" | "h1" | "h2" | "h3" | "bullet-list" | "numbered-list" | "checklist"

export interface LinkTarget {
  from: number
  to: number
  mark: Mark | null
}

/** ProseMirror's stock toggle removes a mark when any part of a selection has it. */
export function toggleInlineMark(
  type: MarkType,
  attrs?: Record<string, unknown> | ((state: EditorState) => Record<string, unknown>),
): Command {
  return (state, dispatch, view) => !selectionInFrontmatter(state) && toggleMark(
    type,
    markAttrs(attrs, state),
    {removeWhenPresent: false},
  )(state, dispatch, view)
}

function markAttrs(
  attrs: Record<string, unknown> | ((state: EditorState) => Record<string, unknown>) | undefined,
  state: EditorState,
): Record<string, unknown> | undefined {
  return typeof attrs === "function" ? attrs(state) : attrs
}

/** A range is active only when every selected text node carries the mark. */
export function markActive(state: EditorState, type: MarkType): boolean {
  if (state.selection.empty) {
    return Boolean(type.isInSet(state.storedMarks ?? state.selection.$from.marks()))
  }

  let foundText = false
  let whollyMarked = true
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node) => {
    if (!node.isText) return
    const selectedText = node.textBetween(0, node.nodeSize)
    if (/^\s*$/u.test(selectedText)) return
    foundText = true
    if (!type.isInSet(node.marks)) whollyMarked = false
  })
  return foundText && whollyMarked
}

export function markAllowed(state: EditorState, type: MarkType): boolean {
  return !selectionInFrontmatter(state) && state.selection.$from.parent.type.allowsMarkType(type)
}

export function rememberSelection(state: EditorState): SelectionBookmark {
  return state.selection.getBookmark()
}

export function linkTarget(state: EditorState): LinkTarget {
  const type = state.schema.marks.link
  if (!state.selection.empty) {
    const mark = commonMark(state, type)
    return {from: state.selection.from, to: state.selection.to, mark}
  }

  const mark = type.isInSet(state.storedMarks ?? state.selection.$from.marks()) ?? null
  if (!mark) return {from: state.selection.from, to: state.selection.to, mark: null}

  const parentStart = state.selection.$from.start()
  const offset = state.selection.$from.parentOffset
  let from = offset
  let to = offset
  state.selection.$from.parent.forEach((node, nodeOffset) => {
    if (!mark.isInSet(node.marks)) return
    const nodeEnd = nodeOffset + node.nodeSize
    if (nodeOffset <= offset && nodeEnd >= offset) {
      from = nodeOffset
      to = nodeEnd
    } else if (nodeEnd === from) {
      from = nodeOffset
    } else if (nodeOffset === to) {
      to = nodeEnd
    }
  })
  return {from: parentStart + from, to: parentStart + to, mark}
}

export function validateLinkHref(value: string): string {
  const href = value.trim()
  if (!href || href.length > 2048) throw new Error("Link URL is empty or too long")
  if (!/^(?:https?:\/\/|mailto:|\/|#)/iu.test(href)) {
    throw new Error("Link URL must be HTTP(S), mailto, root-relative, or a fragment")
  }
  return href
}

function commonMark(state: EditorState, type: MarkType): Mark | null {
  let common: Mark | null | undefined
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node) => {
    if (!node.isText) return
    const mark = type.isInSet(node.marks) ?? null
    if (common === undefined) common = mark
    else if (common === null || mark === null || !common.eq(mark)) common = null
  })
  return common ?? null
}

/** Returns a value only when every selected text block has the same block kind. */
export function activeBlockType(state: EditorState): BlockTypeName | null {
  const kinds = new Set<BlockTypeName>()
  selectedTextblocks(state).forEach(({node, $pos}) => {
    const item = ancestorAt($pos, state.schema.nodes.list_item)
    if (item) {
      const list = listParentAt($pos)
      if (!list) return
      kinds.add(list.node.type === state.schema.nodes.ordered_list
        ? "numbered-list"
        : item.node.attrs.task === null ? "bullet-list" : "checklist")
    } else if (node.type === state.schema.nodes.heading) {
      kinds.add(`h${node.attrs.level}` as BlockTypeName)
    } else {
      kinds.add("paragraph")
    }
  })
  return kinds.size === 1 ? [...kinds][0] : null
}

export interface ListStyleDefaults {
  bullet: string
  orderedDelimiter: string
}

/**
 * Block types never apply to table cells: a cell holds one line of inline
 * content, and a list type would retype the list around a table in a list item.
 */
export function selectionInTableCell(state: EditorState): boolean {
  return selectedTextblocks(state).some(({node}) => isCell(node))
}

/** Toolbar block conversion, kept as one ProseMirror history transaction. */
export function setBlockTypeCommand(type: BlockTypeName, defaults: ListStyleDefaults): Command {
  return (state, dispatch) => {
    if (selectionInTableCell(state)) return false
    const active = activeBlockType(state)
    if (active === type && !isListType(type)) return false

    if (type === "paragraph" && isListType(active)) return liftListItem(state.schema.nodes.list_item)(state, dispatch)
    if (type.startsWith("h") || type === "paragraph") {
      if (hasSelectedListItem(state)) return false
      const attrs = type === "paragraph" ? undefined : {level: Number(type.slice(1)), style: "atx"}
      return runAsOne(state, dispatch, [setEveryTextblock(type === "paragraph" ? state.schema.nodes.paragraph : state.schema.nodes.heading, attrs)])
    }

    const listType = type === "numbered-list" ? state.schema.nodes.ordered_list : state.schema.nodes.bullet_list
    const listAttrs = type === "numbered-list"
      ? {order: 1, delimiter: defaults.orderedDelimiter}
      : {marker: defaults.bullet}
    const listParents = selectedListParents(state)
    if (listParents.length > 0) {
      if (selectedTextblocks(state).some(({ $pos }) => !ancestorAt($pos, state.schema.nodes.list_item))) return false
      const tr = state.tr
      for (const {pos, node} of [...listParents].sort((a, b) => b.pos - a.pos)) {
        const attrs = node.type === listType ? node.attrs : listAttrs
        if (node.type !== listType) tr.setNodeMarkup(pos, listType, attrs)
      }
      setSelectedTaskState(tr, type === "checklist" ? "initialize" : null)
      if (!tr.docChanged) return false
      dispatch?.(tr.scrollIntoView())
      return true
    }

    return runAsOne(state, dispatch, [
      setEveryTextblock(state.schema.nodes.paragraph),
      wrapInList(listType, listAttrs),
      setTaskStateCommand(type === "checklist" ? "initialize" : null),
    ])
  }
}

/**
 * Input rule handler: `[ ] ` or `[x] ` typed in a list item makes it a task.
 * A table cell inside a list item is not the item's text, so it never fires there.
 */
export function taskFromInput(state: EditorState, match: RegExpMatchArray, start: number, end: number): Transaction | null {
  const $from = state.selection.$from
  const role = $from.parent.type.spec.tableRole
  if (role === "cell" || role === "header_cell") return null
  const item = ancestorAt($from, state.schema.nodes.list_item)
  return item ? state.tr.delete(start, end).setNodeAttribute(item.pos, "task", match[1].toLowerCase() === "x") : null
}

/** List Tab, Shift-Tab and Enter. The table keymap must come before it. */
export function listKeymap(itemType: NodeType): Plugin {
  return keymap({
    "Tab": sinkListItem(itemType),
    "Shift-Tab": liftListItem(itemType),
    "Enter": splitListItemCommand(itemType),
  })
}

/** Continue a checklist with a fresh unchecked item; stock behavior handles empty-item exit. */
export function splitListItemCommand(itemType: NodeType): Command {
  return (state, dispatch, view) => {
    const current = ancestorAt(state.selection.$from, itemType)
    const task = current?.node.attrs.task
    if (current && state.selection.$from.parent.content.size === 0) {
      return liftListItem(itemType)(state, dispatch, view)
    }
    return splitListItem(itemType)(state, dispatch ? (tr) => {
      if (task !== null && task !== undefined) {
        const $head = tr.doc.resolve(tr.selection.head)
        const next = ancestorAt($head, itemType)
        if (next) tr.setNodeAttribute(next.pos, "task", false)
      }
      dispatch(tr)
    } : undefined, view)
  }
}

function isListType(type: BlockTypeName | null): boolean {
  return type === "bullet-list" || type === "numbered-list" || type === "checklist"
}

function hasSelectedListItem(state: EditorState): boolean {
  return selectedTextblocks(state).some(({ $pos }) => Boolean(ancestorAt($pos, state.schema.nodes.list_item)))
}

function selectedTextblocks(state: EditorState): Array<{node: import("prosemirror-model").Node; $pos: import("prosemirror-model").ResolvedPos}> {
  const found: Array<{node: import("prosemirror-model").Node; $pos: import("prosemirror-model").ResolvedPos}> = []
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
    if (node.isTextblock) found.push({node, $pos: state.doc.resolve(pos + 1)})
  })
  if (found.length === 0 && state.selection.$from.parent.isTextblock) found.push({node: state.selection.$from.parent, $pos: state.selection.$from})
  return found
}

function ancestorAt($pos: import("prosemirror-model").ResolvedPos, type: NodeType): {node: import("prosemirror-model").Node; pos: number} | null {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type === type) return {node: $pos.node(depth), pos: $pos.before(depth)}
  }
  return null
}

function listParentAt($pos: import("prosemirror-model").ResolvedPos): {node: import("prosemirror-model").Node; pos: number} | null {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.name === "bullet_list" || node.type.name === "ordered_list") return {node, pos: $pos.before(depth)}
  }
  return null
}

function selectedListParents(state: EditorState): Array<{node: import("prosemirror-model").Node; pos: number}> {
  const byPosition = new Map<number, import("prosemirror-model").Node>()
  selectedTextblocks(state).forEach(({ $pos }) => {
    const list = listParentAt($pos)
    if (list) byPosition.set(list.pos, list.node)
  })
  return [...byPosition].map(([pos, node]) => ({pos, node}))
}

function setEveryTextblock(type: NodeType, attrs?: Record<string, unknown>): Command {
  return (state, dispatch) => {
    const tr = state.tr
    selectedTextblocks(state).forEach(({node, $pos}) => {
      const pos = $pos.before($pos.depth)
      if (node.type !== type || (attrs && !Object.entries(attrs).every(([key, value]) => node.attrs[key] === value))) {
        tr.setBlockType(pos, pos + node.nodeSize, type, attrs)
      }
    })
    if (tr.docChanged) dispatch?.(tr)
    return true
  }
}

function setTaskStateCommand(task: boolean | null | "initialize"): Command {
  return (state, dispatch) => {
    const tr = state.tr
    setSelectedTaskState(tr, task)
    if (tr.docChanged) dispatch?.(tr)
    return true
  }
}

function setSelectedTaskState(tr: Transaction, task: boolean | null | "initialize"): void {
  const positions: number[] = []
  tr.doc.nodesBetween(tr.selection.from, tr.selection.to, (node, pos) => {
    if (node.type.name !== "list_item") return
    if (task === "initialize" ? node.attrs.task === null : node.attrs.task !== task) positions.push(pos)
  })
  for (const pos of positions.reverse()) tr.setNodeAttribute(pos, "task", task === "initialize" ? false : task)
}

function runAsOne(state: EditorState, dispatch: ((tr: Transaction) => void) | undefined, commands: Command[]): boolean {
  let working = state
  const transactions: Transaction[] = []
  for (const command of commands) {
    const applied = command(working, (tr) => {
      transactions.push(tr)
      working = working.apply(tr)
    })
    if (!applied) return false
  }
  if (transactions.length === 0) return false
  if (dispatch) {
    const combined = state.tr
    transactions.forEach((transaction) => transaction.steps.forEach((step) => combined.step(step)))
    combined.setSelection(Selection.fromJSON(combined.doc, working.selection.toJSON()))
    dispatch(combined.scrollIntoView())
  }
  return true
}
