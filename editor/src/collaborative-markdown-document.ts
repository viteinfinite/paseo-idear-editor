import * as Y from "yjs"
import {
  MarkdownDocument,
  type BlockCommand,
  type Dialect,
  type SourceEdit,
  type SourcePatch,
  type Transaction,
} from "./markdown-document.js"

export interface CollaborativeMarkdownOptions {
  doc?: Y.Doc
  source?: string
  dialect?: Dialect
  textName?: string
}

export type CollaborativeMarkdownObserver = (
  document: MarkdownDocument,
  transaction: Y.Transaction,
) => void

/**
 * Keeps Markdown source canonical in one Y.Text. The Lezer-backed
 * MarkdownDocument is always a derived projection of the converged text.
 */
export class CollaborativeMarkdownDocument {
  readonly doc: Y.Doc
  readonly text: Y.Text
  readonly undoManager: Y.UndoManager

  private readonly dialect: Dialect
  private readonly observers = new Set<CollaborativeMarkdownObserver>()
  private projection: MarkdownDocument

  constructor(options: CollaborativeMarkdownOptions = {}) {
    this.doc = options.doc ?? new Y.Doc()
    this.text = this.doc.getText(options.textName ?? "markdown")
    this.dialect = options.dialect ?? "gfm"

    if (this.text.length === 0 && options.source) {
      const initialSource = options.source
      this.doc.transact(() => this.text.insert(0, initialSource), this)
    }

    this.projection = MarkdownDocument.open(this.text.toString(), {dialect: this.dialect})
    this.undoManager = new Y.UndoManager(this.text, {
      trackedOrigins: new Set([this]),
    })

    this.text.observe((_event, transaction) => {
      const nextSource = this.text.toString()
      const edit = singleSourceEdit(this.projection.source, nextSource)
      if (edit) this.projection.applySourceEdits([edit])
      for (const observer of this.observers) observer(this.projection, transaction)
    })
  }

  get source(): string {
    return this.text.toString()
  }

  get document(): MarkdownDocument {
    return this.projection
  }

  observe(observer: CollaborativeMarkdownObserver): () => void {
    this.observers.add(observer)
    return () => this.observers.delete(observer)
  }

  applySourceEdits(edits: readonly SourceEdit[]): Transaction {
    const transaction = this.projection.applySourceEdits(edits)
    this.applyPatches(transaction.patches)
    return {...transaction, after: this.source}
  }

  apply(command: BlockCommand): Transaction {
    const transaction = this.projection.apply(command)
    this.applyPatches(transaction.patches)
    return {...transaction, after: this.source}
  }

  relativePosition(index: number, association = 0): Y.RelativePosition {
    if (!Number.isInteger(index) || index < 0 || index > this.text.length) {
      throw new Error(`Invalid Markdown position: ${index}`)
    }
    return Y.createRelativePositionFromTypeIndex(this.text, index, association)
  }

  absolutePosition(position: Y.RelativePosition): number | null {
    const absolute = Y.createAbsolutePositionFromRelativePosition(position, this.doc)
    return absolute?.type === this.text ? absolute.index : null
  }

  undo(): void {
    this.undoManager.undo()
  }

  redo(): void {
    this.undoManager.redo()
  }

  private applyPatches(patches: readonly SourcePatch[]): void {
    if (patches.length === 0) return
    this.doc.transact(() => {
      for (const patch of [...patches].sort((a, b) => b.start - a.start)) {
        if (patch.end > patch.start) this.text.delete(patch.start, patch.end - patch.start)
        if (patch.insert) this.text.insert(patch.start, patch.insert)
      }
    }, this)
  }
}

export function synchronizeMarkdownDocuments(source: Y.Doc, target: Y.Doc): void {
  Y.applyUpdate(target, Y.encodeStateAsUpdate(source))
}

export function singleSourceEdit(before: string, after: string): SourceEdit | null {
  if (before === after) return null
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix++
  return {
    start: prefix,
    end: before.length - suffix,
    insert: after.slice(prefix, after.length - suffix),
  }
}
