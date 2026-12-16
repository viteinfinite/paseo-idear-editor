import {tauriInvoke, runtimePlatform} from "../runtime-mode.js"

export interface FolderWindowContext {
  kind: "empty" | "folder" | "library"
  state?: "opening" | "active" | "empty"
  windowLabel: string
  contextId?: string
  rootIdentity?: string
  root?: string
  displayName?: string
  linkedRepositoryId?: string
  capabilities?: {browse: boolean; write: boolean; terminal: boolean; history: boolean; checkpoints: boolean; sync: boolean}
}
export let folderWindowContext: FolderWindowContext | null = null
export async function resolveFolderWindowContext(runtimeWindow: unknown = window): Promise<FolderWindowContext | null> {
  if (await runtimePlatform(runtimeWindow) !== "desktop") return null
  const invoke = tauriInvoke(runtimeWindow)
  if (!invoke) return null
  let value = await invoke("current_window_context") as FolderWindowContext
  const deadline = Date.now() + 5000
  // Hidden WebViews may bootstrap while their native root is still reserved.
  // Never initialize an empty editor or issue document calls for that lease.
  while (value?.state === "opening") {
    if (Date.now() >= deadline) throw new Error("This folder is still opening. Retry after native opening finishes.")
    await new Promise(resolve => setTimeout(resolve, 10))
    value = await invoke("current_window_context") as FolderWindowContext
  }
  if (!["empty", "folder", "library"].includes(value?.kind)) throw new Error("Invalid native window context")
  folderWindowContext = value
  return value
}
export function activeFolderContextId(repositoryId: string): string | undefined {
  return folderWindowContext?.kind === "folder" && folderWindowContext.contextId === repositoryId ? repositoryId : undefined
}
export function folderLayoutKey(base: string): string {
  return folderWindowContext?.root ? `${base}:${folderWindowContext.rootIdentity ?? folderWindowContext.root}` : base
}
export function folderHasIntegration(capability: "history" | "checkpoints" | "sync"): boolean {
  if (!folderWindowContext || folderWindowContext.kind === "library") return true
  return folderWindowContext.capabilities?.[capability] === true
}
