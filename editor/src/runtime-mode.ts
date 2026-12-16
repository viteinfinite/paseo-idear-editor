export type RuntimeMode = "tauri" | "browser-debug"

export interface RuntimeCapabilities {
  mode: RuntimeMode
  nativeWorkspace: boolean
  localDebugStorage: boolean
}

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>

interface RuntimeWindow {
  __TAURI__?: {core?: {invoke?: Invoke}}
}

/**
 * Tauri explicitly exposes its IPC function to the WebView. Its presence is
 * the capability boundary; a regular browser gets only development storage.
 */
export function runtimeCapabilities(runtimeWindow?: unknown): RuntimeCapabilities {
  const invoke = (runtimeWindow as RuntimeWindow | undefined)?.__TAURI__?.core?.invoke
  if (typeof invoke === "function") {
    return {mode: "tauri", nativeWorkspace: true, localDebugStorage: false}
  }
  return {mode: "browser-debug", nativeWorkspace: false, localDebugStorage: true}
}

export function currentRuntimeCapabilities(): RuntimeCapabilities {
  return runtimeCapabilities(typeof window === "undefined" ? undefined : window as RuntimeWindow)
}

export function runtimeWorkspaceLabel(capabilities: RuntimeCapabilities, nativeLabel: string): string {
  return capabilities.nativeWorkspace ? nativeLabel : "Browser debug"
}

export function tauriInvoke(runtimeWindow?: unknown): Invoke | undefined {
  const invoke = (runtimeWindow as RuntimeWindow | undefined)?.__TAURI__?.core?.invoke
  return typeof invoke === "function" ? invoke : undefined
}

export type RuntimePlatform = "android" | "ios" | "desktop" | "browser-debug"

/** Native builds are authoritative; viewport and input capabilities are not platform identity. */
export async function runtimePlatform(runtimeWindow?: unknown): Promise<RuntimePlatform> {
  const invoke = tauriInvoke(runtimeWindow)
  if (!invoke) return "browser-debug"
  const platform = await invoke("runtime_platform")
  if (typeof platform !== "string") throw new Error("Invalid native runtime platform")
  return platform === "android" || platform === "ios" ? platform : "desktop"
}
