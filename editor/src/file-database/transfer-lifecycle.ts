export interface TransferDatabaseView {
  element: HTMLElement
  settleEdits(): Promise<boolean>
  freeze(value: boolean): void
  refresh(): void | Promise<void>
}
const views = new Map<TransferDatabaseView, string>()

/** Mounted database views own their edits; transfers ask them to settle as a group. */
export function registerTransferDatabaseView(repositoryId: string, view: TransferDatabaseView): () => void {
  views.set(view, repositoryId)
  return () => {views.delete(view)}
}
export async function prepareDatabaseTransfer(repositoryId: string): Promise<() => void> {
  const affected = [...views].filter(([, id]) => id === repositoryId).map(([view]) => view)
  const previous = affected.map(view => view.element.inert)
  affected.forEach(view => {view.element.inert = true})
  function release(): void {
    affected.forEach((view, index) => {
      view.freeze(false)
      view.element.inert = previous[index]!
    })
  }
  try {
    for (const view of affected) {
      if (!await view.settleEdits()) throw new Error("Finish or resolve the current database edit before moving files")
    }
    affected.forEach(view => view.freeze(true))
    return release
  } catch (error) {
    release()
    throw error
  }
}
export async function refreshTransferDatabases(repositoryId: string): Promise<void> {
  for (const [view, id] of [...views]) if (id === repositoryId) await view.refresh()
}
