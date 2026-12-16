import type {NativeMenuIcon} from "./git-badges.js"

export type SidebarMenuAction = {
  label: string
  run(): void | Promise<void>
  disabled?: boolean
  /** AppKit NativeIcon name, or raw RGBA for the existing Git mark. */
  icon?: NativeMenuIcon | string
  checked?: boolean
}

type NativeMenu = {popup(): Promise<void>; close(): Promise<void>}
type NativeMenuApi = {
  Menu: {new: (options: {items: {id: string; text: string; enabled: boolean; icon?: NativeMenuIcon | string; checked?: boolean}[]}) => Promise<NativeMenu>}
}
type TauriMenuWindow = Window & {
  __TAURI__?: {
    menu?: NativeMenuApi
    window?: {getCurrentWindow(): {label: string}}
    event?: {listen(event: string, handler: (event: {payload: string}) => void): Promise<() => void>}
  }
}
type Invocation = {
  generation: number
  ids: string[]
  actions: readonly SidebarMenuAction[]
  isCurrent(): boolean
}

/** Own one native popup; the sidebar owns action policy and context validity. */
export class SidebarNativeMenu {
  private generation = 0
  private showingGeneration: number | null = null
  private menu: NativeMenu | null = null
  private invocation: Invocation | null = null
  private disposed = false
  private listening: Promise<void> | null = null
  private unlisten: (() => void) | null = null

  constructor(private readonly onError: (error: unknown) => void) {}

  isAvailable(): boolean {
    const tauri = (window as TauriMenuWindow).__TAURI__
    return !this.disposed && /Mac/u.test(navigator.platform)
      && typeof tauri?.menu?.Menu.new === "function"
      && typeof tauri.window?.getCurrentWindow === "function"
      && typeof tauri.event?.listen === "function"
  }

  isShowing(): boolean {
    return this.showingGeneration !== null
  }

  async show(actions: readonly SidebarMenuAction[], isCurrent: () => boolean): Promise<boolean> {
    if (!this.isAvailable()) return false
    this.dismiss()
    const generation = this.generation
    this.showingGeneration = generation
    const tauri = (window as TauriMenuWindow).__TAURI__!
    const current = () => !this.disposed && generation === this.generation && isCurrent()
    try {
      await this.listen()
      if (!current()) return true
      const label = tauri.window!.getCurrentWindow().label
      const token = crypto.randomUUID()
      const ids = actions.map((_, index) => `sidebar-context|${label}|${token}|${index}`)
      // Tauri retains action channels in a global table even after menu.close().
      // One scoped event listener and unique IDs avoid leaks and stale selection reuse.
      const menu = await tauri.menu!.Menu.new({items: actions.map((action, index) => ({
        id: ids[index]!, text: action.label, enabled: !action.disabled,
        ...(action.checked !== undefined ? {checked: action.checked} : {icon: action.icon ?? nativeMenuIcon(action.label)}),
      }))})
      if (!current()) {
        this.release(menu)
        return true
      }
      this.menu = menu
      this.invocation = {generation, ids, actions, isCurrent}
      await menu.popup()
      // macOS popup tracking completes on selection or cancellation. Retain
      // the invocation because its selection event can arrive afterward.
      return true
    } catch (error) {
      if (generation !== this.generation || this.disposed) return true
      this.dismiss()
      this.onError(error)
      return false
    } finally {
      if (this.showingGeneration === generation) this.showingGeneration = null
    }
  }

  dismiss(): void {
    this.generation += 1
    this.showingGeneration = null
    this.invocation = null
    const menu = this.menu
    this.menu = null
    if (menu) this.release(menu)
  }

  dispose(): void {
    this.disposed = true
    this.dismiss()
    this.unlisten?.()
    this.unlisten = null
  }

  private listen(): Promise<void> {
    if (!this.listening) {
      this.listening = (window as TauriMenuWindow).__TAURI__!.event!.listen(
        "sidebar-native-menu-action", event => this.select(event.payload),
      ).then(unlisten => {
        if (this.disposed) unlisten()
        else this.unlisten = unlisten
      }).catch(error => {
        this.listening = null
        throw error
      })
    }
    return this.listening
  }

  private select(id: string): void {
    const invocation = this.invocation
    if (!invocation || this.disposed || invocation.generation !== this.generation || !invocation.isCurrent()) return
    const index = invocation.ids.indexOf(id)
    const action = invocation.actions[index]
    if (!action || action.disabled) return
    this.dismiss()
    const selectedGeneration = this.generation
    void Promise.resolve().then(() => {
      if (!this.disposed && this.generation === selectedGeneration && invocation.isCurrent()) return action.run()
    }).catch(this.onError)
  }

  private release(menu: NativeMenu): void {
    void menu.close().catch(this.onError)
  }
}

/** Semantic NativeIcon names; our AppKit integration renders them as SF Symbols. */
export function nativeMenuIcon(label: string): string {
  if (/^(New|Add) /iu.test(label)) return "Add"
  if (/^Delete/iu.test(label)) return "TrashEmpty"
  if (/^Close/iu.test(label)) return "StopProgressFreestanding"
  if (/^Reveal/iu.test(label)) return "RevealFreestanding"
  if (/settings/iu.test(label)) return "PreferencesGeneral"
  if (/Versions/iu.test(label)) return "RefreshFreestanding"
  if (/database/iu.test(label)) return "ColumnView"
  if (/left/iu.test(label)) return "GoLeft"
  if (/right/iu.test(label)) return "GoRight"
  if (/sync|fetch|pull|push/iu.test(label)) return "RefreshFreestanding"
  return "ListView"
}

/** Present captured feature actions without keeping an invisible HTML menu open. */
export class NativeActionMenu {
  private readonly native = new SidebarNativeMenu(error => console.error("Native contextual menu:", error))
  private generation = 0

  show(actions: readonly SidebarMenuAction[], isCurrent: () => boolean, fallback: () => void): boolean {
    if (!this.native.isAvailable()) return false
    this.dismiss()
    const generation = this.generation
    const current = () => generation === this.generation && isCurrent()
    void this.native.show(actions, current).then(shown => {
      if (!shown && current()) fallback()
    })
    return true
  }

  dismiss(): void { this.generation++; this.native.dismiss() }
  dispose(): void { this.generation++; this.native.dispose() }
}
