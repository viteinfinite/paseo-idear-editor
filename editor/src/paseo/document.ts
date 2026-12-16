import * as Y from "yjs"
import {singleSourceEdit} from "../collaborative-markdown-document.js"
import {applyTextEdits, textEdits} from "./text-edits.js"

export type PaseoRpc = <T>(method: string, args: Record<string, unknown>) => Promise<T>
interface SyncResult {generation: string; update: string}

function encode(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary)
}
function decode(value: string): Uint8Array {
  return Uint8Array.from(atob(value), chr => chr.charCodeAt(0))
}

/** Three-way merge of whole texts, using Yjs on a shared base as the merge engine. */
export function mergeTexts(base: string, ours: string, theirs: string): string {
  if (ours === base || ours === theirs) return theirs
  if (theirs === base) return ours
  const seed = new Y.Doc()
  seed.getText("t").insert(0, base)
  const state = Y.encodeStateAsUpdate(seed)
  const branch = (target: string) => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, state)
    applyTextEdits(doc.getText("t"), textEdits(base, target))
    return doc
  }
  const merged = branch(theirs)
  const local = branch(ours)
  Y.applyUpdate(merged, Y.encodeStateAsUpdate(local))
  const result = merged.getText("t").toString()
  for (const doc of [seed, merged, local]) doc.destroy()
  return result
}

/** Only the daemon seeds Markdown. A retry sends the same idempotent Yjs changes,
 * including delete sets, even if an earlier acknowledgement was lost. */
export class PaseoDocument {
  private doc!: Y.Doc
  private text!: Y.Text
  private history!: Y.UndoManager
  /** The daemon's state as last acknowledged: the base for rebasing a draft onto a replaced room. */
  private confirmed!: Y.Doc
  private pending: Uint8Array[] = []
  private inFlight?: Promise<void>
  private deferred?: Uint8Array
  private disposed = false
  /** Rebased drafts are sent like typing but are not an undo step. */
  private readonly rebaseOrigin = {}

  private constructor(private readonly rpc: PaseoRpc, readonly path: string, private generation: string,
    initial: string) {
    this.load(decode(initial))
  }
  private load(state: Uint8Array): void {
    this.history?.destroy()
    this.doc?.destroy()
    this.confirmed?.destroy()
    const doc = new Y.Doc()
    this.doc = doc
    this.confirmed = new Y.Doc()
    Y.applyUpdate(doc, state)
    Y.applyUpdate(this.confirmed, state)
    this.text = doc.getText("markdown")
    const history = new Y.UndoManager(this.text, {trackedOrigins: new Set([this])})
    this.history = history
    this.pending = []
    this.deferred = undefined
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === this || origin === history || origin === this.rebaseOrigin) this.pending.push(update)
    })
  }
  static async open(rpc: PaseoRpc, path: string): Promise<PaseoDocument> {
    const initial = await rpc<SyncResult>("syncDocument", {path})
    return new PaseoDocument(rpc, path, initial.generation, initial.update)
  }
  get source(): string {return this.text.toString()}
  get dirty(): boolean {return this.pending.length > 0}
  edit(source: string): void {
    const edit = singleSourceEdit(this.source, source)
    if (!edit) return
    this.doc.transact(() => {
      if (edit.end > edit.start) this.text.delete(edit.start, edit.end - edit.start)
      if (edit.insert) this.text.insert(edit.start, edit.insert)
    }, this)
  }
  get canUndo(): boolean {return this.history.canUndo()}
  get canRedo(): boolean {return this.history.canRedo()}
  /** Edits close together share an undo step; this keeps the next one separate. */
  closeUndoStep(): void {this.history.stopCapturing()}
  undo(): boolean {return this.history.undo() !== null}
  redo(): boolean {return this.history.redo() !== null}
  sync(canReceive: () => boolean, received: (source: string) => void): Promise<void> {
    if (!this.inFlight) {
      this.inFlight = this.exchange(canReceive, received).finally(() => {this.inFlight = undefined})
    }
    return this.inFlight
  }
  private async exchange(canReceive: () => boolean, received: (source: string) => void): Promise<void> {
    if (this.disposed) return
    const doc = this.doc
    const count = this.pending.length
    const sent = count ? Y.mergeUpdates(this.pending.slice(0, count)) : undefined
    const reply = await this.rpc<SyncResult>("syncDocument", {
      path: this.path, generation: this.generation, vector: encode(Y.encodeStateVector(doc)),
      ...(sent ? {update: encode(sent)} : {}),
    })
    if (this.disposed || doc !== this.doc) return
    if (reply.generation !== this.generation) {
      this.rebase(reply, canReceive, received)
      return
    }
    const incoming = decode(reply.update)
    if (sent) Y.applyUpdate(this.confirmed, sent)
    Y.applyUpdate(this.confirmed, incoming)
    const update = this.deferred ? Y.mergeUpdates([this.deferred, incoming]) : incoming
    if (canReceive()) {
      const before = this.source
      Y.applyUpdate(this.doc, update)
      this.deferred = undefined
      if (this.source !== before) received(this.source)
    } else {
      this.deferred = update
    }
    this.pending.splice(0, count)
  }
  /** The daemon replaced the room (plugin reload, restart, idle eviction). Join the
   * new one and carry over local edits the daemon had not acknowledged. */
  private rebase(reply: SyncResult, canReceive: () => boolean, received: (source: string) => void): void {
    // Wait for IME composition to end; the next sync gets the new room again.
    if (!canReceive()) return
    if (this.deferred) Y.applyUpdate(this.doc, this.deferred)
    const base = this.confirmed.getText("markdown").toString()
    const local = this.source
    const fresh = new Y.Doc()
    Y.applyUpdate(fresh, decode(reply.update))
    const server = fresh.getText("markdown").toString()
    fresh.destroy()
    const merged = mergeTexts(base, local, server)
    this.generation = reply.generation
    this.load(decode(reply.update))
    applyTextEdits(this.text, textEdits(server, merged), this.rebaseOrigin)
    if (this.source !== local) received(this.source)
  }
  destroy(): void {
    this.disposed = true
    this.history.destroy()
    this.doc.destroy()
    this.confirmed.destroy()
  }
}
