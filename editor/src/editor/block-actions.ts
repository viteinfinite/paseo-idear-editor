import {Fragment, type Node as ProseMirrorNode} from "prosemirror-model"
import {closeHistory} from "prosemirror-history"
import {Selection, TextSelection, type EditorState, type Transaction} from "prosemirror-state"
import {incomplete, spelledChildCount} from "./trailing-paragraph.js"
import {isFrontmatter} from "./frontmatter/source.js"

export interface BlockDestination {parentId: string; beforeId: string | null}
export interface BlockTarget {
  id: string
  parentId: string
  kind: "block" | "list" | "item"
  position: number
  end: number
  actionable: boolean
  /** Lasso selection excludes headings while preserving their existing single-block actions. */
  selectable: boolean
}
interface Entry extends BlockTarget {node: ProseMirrorNode; parent: ProseMirrorNode}

/** IDs belong to one document revision. Selection changes keep them; edits invalidate them. */
export class BlockActions {
  private document: ProseMirrorNode | null = null
  private revision = 0
  private entries: Entry[] = []
  private selectedIds: string[] = []
  private selectionAnchorId: string | null = null

  constructor(private readonly state: () => EditorState, private readonly dispatch: (transaction: Transaction) => void) {}

  targets(): readonly BlockTarget[] {
    this.refresh()
    return this.entries.map(({node: _node, parent: _parent, ...target}) => target)
  }

  selected(): BlockTarget | null {
    this.refresh()
    const {from, to} = this.state().selection
    const candidates = this.entries.filter((entry) => entry.kind !== "list" && entry.position <= from && entry.end >= to)
    const selected = candidates.at(-1)
    if (!selected) return null
    const {node: _node, parent: _parent, ...target} = selected
    return target
  }

  /** Select one actionable block as the anchor for a later Shift extension. */
  select(id: string): boolean {
    this.refresh()
    const target = this.entries.find((entry) => entry.id === id && entry.actionable)
    if (!target) return false
    this.selectedIds = [id]
    this.selectionAnchorId = id
    return true
  }

  /** Extend the current selection from its original anchor through contiguous actionable siblings. */
  extendSelection(id: string): boolean {
    this.refresh()
    const target = this.entries.find((entry) => entry.id === id && entry.actionable)
    if (!target) return false
    const anchor = this.entries.find((entry) => entry.id === this.selectionAnchorId && entry.actionable)
    if (!anchor) return this.select(id)
    if (anchor.parentId !== target.parentId) return false
    const siblings = this.entries.filter((entry) => entry.parentId === anchor.parentId)
    const anchorIndex = siblings.indexOf(anchor)
    const targetIndex = siblings.indexOf(target)
    if (anchorIndex < 0 || targetIndex < 0) return false
    const start = Math.min(anchorIndex, targetIndex)
    const end = Math.max(anchorIndex, targetIndex)
    const range = siblings.slice(start, end + 1)
    if (range.some((entry) => !entry.selectable)) return false
    this.selectedIds = range.map((entry) => entry.id)
    return true
  }

  /** Return selected blocks in document order while their document revision is current. */
  selectedTargets(): readonly BlockTarget[] {
    this.refresh()
    const byId = new Map(this.entries.map((entry) => [entry.id, entry]))
    return this.selectedIds.flatMap((id) => {
      const entry = byId.get(id)
      if (!entry?.actionable) return []
      const {node: _node, parent: _parent, ...target} = entry
      return [target]
    })
  }

  clearSelection(): void {
    this.selectedIds = []
    this.selectionAnchorId = null
  }

  adjacent(id: string, direction: "up" | "down"): BlockDestination | null {
    this.refresh()
    const source = this.entries.find((entry) => entry.id === id)
    if (!source) return null
    const siblings = this.entries.filter((entry) => entry.parentId === source.parentId)
    const index = siblings.indexOf(source)
    if (direction === "up") return index > 0 ? {parentId: source.parentId, beforeId: siblings[index - 1].id} : null
    return index >= 0 && index < siblings.length - 1
      ? {parentId: source.parentId, beforeId: siblings[index + 2]?.id ?? null} : null
  }

  adjacentGroup(ids: readonly string[], direction: "up" | "down"): BlockDestination | null {
    const group = this.groupEntries(ids)
    if (!group) return null
    const siblings = this.entries.filter((entry) => entry.parentId === group[0].parentId)
    const start = siblings.indexOf(group[0])
    const end = siblings.indexOf(group[group.length - 1])
    if (direction === "up") return start > 0
      ? {parentId: group[0].parentId, beforeId: siblings[start - 1].id} : null
    return end >= 0 && end < siblings.length - 1
      ? {parentId: group[0].parentId, beforeId: siblings[end + 2]?.id ?? null} : null
  }

  adjacentSibling(id: string, direction: "up" | "down"): BlockTarget | null {
    this.refresh()
    const source = this.entries.find((entry) => entry.id === id && entry.actionable)
    if (!source) return null
    const siblings = this.entries.filter((entry) => entry.parentId === source.parentId)
    const index = siblings.indexOf(source)
    const neighbor = siblings[index + (direction === "up" ? -1 : 1)]
    if (!neighbor?.actionable) return null
    const {node: _node, parent: _parent, ...target} = neighbor
    return target
  }

  canMove(id: string, destination: BlockDestination): boolean {
    return this.movedDocument(id, destination) !== null
  }

  move(id: string, destination: BlockDestination): boolean {
    const result = this.movedDocument(id, destination)
    if (!result) return false
    this.apply(result.doc, [result.source])
    return true
  }

  canMoveGroup(ids: readonly string[], destination: BlockDestination): boolean {
    return this.movedDocumentGroup(ids, destination) !== null
  }

  moveGroup(ids: readonly string[], destination: BlockDestination): boolean {
    const result = this.movedDocumentGroup(ids, destination)
    if (!result) return false
    this.apply(result.doc, result.sources, result.sources[0].position)
    this.refresh()
    const movedIds = result.sources.flatMap((source) => {
      const entry = this.entries.find((candidate) => candidate.node === source.node && candidate.actionable)
      return entry ? [entry.id] : []
    })
    this.selectedIds = movedIds
    this.selectionAnchorId = movedIds[0] ?? null
    return true
  }

  canDelete(id: string): boolean {
    this.refresh()
    return this.entries.some((entry) => entry.id === id && entry.actionable)
  }

  delete(id: string): boolean {
    return this.deleteGroup([id])
  }

  /** Delete one contiguous sibling range in a single structural transaction. */
  deleteGroup(ids: readonly string[]): boolean {
    const sources = this.groupEntries(ids)
    if (!sources) return false
    const removed = new Set(sources.map((source) => source.position))
    const doc = rewriteMany(this.state().doc, 0, removed, -1, null, [])
    this.apply(doc, null, sources[0].position)
    return true
  }

  private refresh(): void {
    const doc = this.state().doc
    if (doc === this.document) return
    this.document = doc
    this.revision += 1
    this.entries = []
    this.clearSelection()
    // Trailing empty paragraphs are editor affordance with no bytes; they are not blocks to act on.
    const spelled = spelledChildCount(doc)
    const visit = (parent: ProseMirrorNode, parentId: string, start: number): void => {
      parent.forEach((node, offset, index) => {
        const position = start + offset
        const kind = isList(node) ? "list" : node.type.name === "list_item" ? "item" : "block"
        const id = `${this.revision}:${position}`
        const actionable = kind !== "list" && !protectedTree(node) && !(parent === doc && index >= spelled)
        this.entries.push({id, parentId, kind, node, parent, position, end: position + node.nodeSize,
          actionable, selectable: actionable && node.type.name !== "heading"})
        // A quote is one block; list containers/items expose only their structural descendants.
        if (kind === "list") visit(node, id, position + 1)
        if (kind === "item") node.forEach((child, childOffset) => {
          if (!isList(child)) return
          const listPosition = position + 1 + childOffset
          const listId = `${this.revision}:${listPosition}`
          this.entries.push({id: listId, parentId: id, kind: "list", node: child, parent: node,
            position: listPosition, end: listPosition + child.nodeSize, actionable: false, selectable: false})
          visit(child, listId, listPosition + 1)
        })
      })
    }
    visit(doc, "document", 0)
  }

  private movedDocument(id: string, destination: BlockDestination): {doc: ProseMirrorNode; source: Entry} | null {
    const result = this.movedDocumentGroup([id], destination)
    return result ? {doc: result.doc, source: result.sources[0]} : null
  }

  private groupEntries(ids: readonly string[]): Entry[] | null {
    this.refresh()
    if (!ids.length || new Set(ids).size !== ids.length) return null
    const group = ids.map((id) => this.entries.find((entry) => entry.id === id && entry.actionable))
    if (group.some((entry) => !entry)) return null
    const entries = group as Entry[]
    const parentId = entries[0].parentId
    if (entries.some((entry) => entry.parentId !== parentId)) return null
    const siblings = this.entries.filter((entry) => entry.parentId === parentId)
    const indexes = entries.map((entry) => siblings.indexOf(entry))
    if (indexes.some((index) => index < 0) || indexes.some((index, offset) => offset > 0 && index !== indexes[offset - 1] + 1)) return null
    return entries
  }

  private movedDocumentGroup(ids: readonly string[], destination: BlockDestination):
    {doc: ProseMirrorNode; sources: Entry[]} | null {
    const sources = this.groupEntries(ids)
    if (!sources) return null
    const state = this.state()
    const sourceParent = sources[0].parent
    const sourceIds = new Set(sources.map((source) => source.id))
    const sourcePositions = new Set(sources.map((source) => source.position))
    const parentEntry = destination.parentId === "document" ? null
      : this.entries.find((entry) => entry.id === destination.parentId && entry.kind === "list")
    const parent = destination.parentId === "document" ? state.doc : parentEntry?.node
    const before = destination.beforeId === null ? null : this.entries.find((entry) => entry.id === destination.beforeId)
    if (!parent || (destination.parentId !== "document" && !parentEntry)
      || (destination.beforeId !== null && (!before || before.parent !== parent))) return null
    if (before && sourceIds.has(before.id)) return null
    if (sources.some((source) => parent === source.node || contains(source.node, parent))) return null
    if (parent !== state.doc && sources.some((source) => source.kind !== "item"
      || (parent !== sourceParent && listType(parent) !== itemType(source.node, source.parent)))) return null
    // Frontmatter stays first; nothing can be appended beyond a protected EOF fence.
    if (parent === state.doc) {
      if (isFrontmatter(before?.node) || (before?.node.type.name === "source_atom" && before.node.attrs.kind === "frontmatter")) return null
      if (!before && incomplete(state.doc.child(spelledChildCount(state.doc) - 1))) return null
    }
    if (sources.some((source) => source.kind === "item") && parent !== state.doc && protectedTree(parent)) return null
    const sourceNodes = sources.map((source) => source.node)
    const inserted = sources[0].kind === "item" && parent === state.doc
      ? [sourceParent.copy(Fragment.fromArray(sourceNodes))] : sourceNodes
    // "Append" lands before trailing empty paragraphs, which have no bytes to sit after.
    const spelled = spelledChildCount(state.doc)
    let fallbackPosition: number | null = null
    if (parent === state.doc && spelled < state.doc.childCount) {
      fallbackPosition = 0
      for (let index = 0; index < spelled; index++) fallbackPosition += state.doc.child(index).nodeSize
    }
    const parentStart = parent === state.doc ? 0 : (parentEntry?.position ?? -1) + 1
    const doc = rewriteMany(state.doc, 0, sourcePositions, parentStart, before?.position ?? fallbackPosition, inserted)
    return doc.eq(state.doc) ? null : {doc, sources}
  }

  private apply(doc: ProseMirrorNode, moved: readonly Entry[] | null, fallback = 0): void {
    const state = this.state()
    const movedEntries = moved ?? []
    const sourceEntry = movedEntries.find((entry) => state.selection.from >= entry.position && state.selection.to < entry.end)
      ?? movedEntries[0] ?? null
    const sourceNode = sourceEntry?.node ?? null
    const relative = sourceEntry ? Math.max(0, state.selection.from - sourceEntry.position) : 0
    const rangeInside = sourceEntry && state.selection instanceof TextSelection
      && state.selection.from >= sourceEntry.position && state.selection.to < sourceEntry.end
    let position = fallback
    if (sourceNode) doc.descendants((node, pos) => { if (node === sourceNode) position = pos + Math.min(relative, node.nodeSize - 1) })
    const transaction = closeHistory(state.tr).replaceWith(0, state.doc.content.size, doc.content)
    const resolved = transaction.doc.resolve(Math.min(position, transaction.doc.content.size))
    transaction.setSelection(rangeInside
      ? TextSelection.between(resolved, transaction.doc.resolve(Math.min(position + state.selection.to - state.selection.from, transaction.doc.content.size)))
      : Selection.near(resolved))
    this.dispatch(transaction.scrollIntoView())
    // Also separate subsequent typing from this structural action.
    this.dispatch(closeHistory(this.state().tr))
  }
}

function isList(node: ProseMirrorNode): boolean { return node.type.name === "bullet_list" || node.type.name === "ordered_list" }
function itemType(item: ProseMirrorNode, parent: ProseMirrorNode): string {
  return item.attrs.task !== null ? "checkbox" : parent.type.name === "ordered_list" ? "ordered" : "bullet"
}
function listType(node: ProseMirrorNode): string {
  const types = new Set<string>()
  node.forEach((item) => types.add(itemType(item, node)))
  return types.size === 1 ? [...types][0] : "mixed"
}
function protectedTree(node: ProseMirrorNode): boolean {
  if (isFrontmatter(node)) return true
  if (node.type.name === "source_atom" || node.type.name === "plugin_block" || incomplete(node)) return true
  let protectedChild = false
  node.descendants((child) => { if (isFrontmatter(child) || child.type.name === "source_atom" || child.type.name === "plugin_block" || incomplete(child)) protectedChild = true })
  return protectedChild
}
function contains(root: ProseMirrorNode, target: ProseMirrorNode): boolean {
  let found = false
  root.descendants((node) => { if (node === target) found = true })
  return found
}

/** Rewrite a contiguous block group by document positions so repeated node values stay distinct. */
function rewriteMany(node: ProseMirrorNode, contentStart: number, removed: ReadonlySet<number>,
  destinationStart: number, beforePosition: number | null, inserted: readonly ProseMirrorNode[]): ProseMirrorNode {
  const children: ProseMirrorNode[] = []
  node.forEach((child, offset) => {
    const position = contentStart + offset
    if (contentStart === destinationStart && position === beforePosition) children.push(...inserted)
    if (removed.has(position)) return
    const next = child.isLeaf ? child
      : rewriteMany(child, position + 1, removed, destinationStart, beforePosition, inserted)
    if (isList(next) && next.childCount === 0) return
    children.push(next)
  })
  if (contentStart === destinationStart && beforePosition === null) children.push(...inserted)
  if (node.type.name === "doc" && children.length === 0) children.push(node.type.schema.nodes.paragraph.create())
  // Markdown joins adjacent lists with the same marker/delimiter. Keep the editor
  // tree consistent with what reopening the source can represent.
  const normalized: ProseMirrorNode[] = []
  for (const child of children) {
    const previous = normalized.at(-1)
    if (previous && isList(previous) && previous.type === child.type
      && previous.attrs.marker === child.attrs.marker && previous.attrs.delimiter === child.attrs.delimiter) {
      normalized[normalized.length - 1] = previous.copy(previous.content.append(child.content))
    } else normalized.push(child)
  }
  const content = Fragment.fromArray(normalized)
  return content.eq(node.content) ? node : node.copy(content)
}
