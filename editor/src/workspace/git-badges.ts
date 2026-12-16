/**
 * Sidebar Git badges (spec 054): a trailing Git logo tinted by working-tree
 * state, with ahead/behind arrows.
 *
 * Status reads cost more than listings, so they run on their own cadence:
 * one read at a time, the next cycle scheduled 5s after the previous one
 * finishes, plus focus and new-badge triggers. Listings never wait on them.
 */
import {createOutlineIcon, type OutlineIconElement} from "../outline-icon.js"
import type {GitBadge, GitChanges} from "./workspace-api.js"

export type GitBadgeState = GitBadge | {kind: "unavailable"}

export interface GitBadgeTarget {
  repositoryId: string
  path: string
  /** False once the badge's render generation is gone or it was disconnected. */
  isCurrent(): boolean
  isVisible(): boolean
  show(state: GitBadgeState): void
}

export interface GitBadgeCheckerOptions {
  isHidden(): boolean
  intervalMs?: number
  soonMs?: number
}

type ReadGitBadge = (repositoryId: string, relativePath: string) => Promise<GitBadge>

const UNAVAILABLE: GitBadgeState = {kind: "unavailable"}

/** Owns badge registration, the read cadence, and the last known status per badge. */
export class GitBadgeChecker {
  private readonly targets = new Set<GitBadgeTarget>()
  private readonly lastKnown = new Map<string, GitBadgeState>()
  private readonly intervalMs: number
  private readonly soonMs: number
  private generation = 0
  private running = false
  private rerunRequested = false
  private destroyed = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerDueAt = 0

  constructor(private readonly read: ReadGitBadge, private readonly options: GitBadgeCheckerOptions) {
    this.intervalMs = options.intervalMs ?? 5000
    this.soonMs = options.soonMs ?? 250
  }

  /** Shows the last known status immediately and asks for a fresh read soon. */
  register(target: GitBadgeTarget): void {
    if (this.destroyed) return
    // Cycles stop while the document is hidden, so prune re-rendered rows here too.
    for (const existing of this.targets) if (!existing.isCurrent()) this.targets.delete(existing)
    this.targets.add(target)
    const known = this.lastKnown.get(badgeKey(target.repositoryId, target.path))
    if (known) target.show(known)
    this.schedule(this.soonMs)
  }

  /** The last status read for a badge, if any; menus decide from it without a read. */
  lastKnownState(repositoryId: string, path: string): GitBadgeState | undefined {
    return this.lastKnown.get(badgeKey(repositoryId, path))
  }

  /** Visible plain repositories whose last status shows a usable upstream. */
  fetchCandidates(): Array<{repositoryId: string; path: string}> {
    const candidates = new Map<string, {repositoryId: string; path: string}>()
    for (const target of this.targets) {
      if (!target.isCurrent() || !target.isVisible()) continue
      const key = badgeKey(target.repositoryId, target.path)
      if (candidates.has(key) || !isBackgroundFetchable(this.lastKnown.get(key))) continue
      candidates.set(key, {repositoryId: target.repositoryId, path: target.path})
    }
    return [...candidates.values()]
  }

  /** A sidebar refresh: in-flight results are dropped, the status cache stays. */
  reset(): void {
    ++this.generation
    this.targets.clear()
  }

  destroy(): void {
    this.destroyed = true
    this.reset()
    this.clearTimer()
  }

  /** Runs a cycle now, or right after the one in progress. */
  async check(): Promise<void> {
    if (this.destroyed) return
    if (this.running) {
      this.rerunRequested = true
      return
    }
    // Hidden documents stop the cadence; the visibility trigger restarts it.
    if (this.options.isHidden()) return
    this.clearTimer()
    this.running = true
    this.rerunRequested = false
    try {
      await this.readVisibleBadges(this.generation)
    } finally {
      this.running = false
      this.schedule(this.rerunRequested ? this.soonMs : this.intervalMs)
    }
  }

  private async readVisibleBadges(generation: number): Promise<void> {
    const read = new Set<string>()
    for (const target of [...this.targets]) {
      if (generation !== this.generation || this.destroyed) return
      if (!target.isCurrent()) {
        this.targets.delete(target)
        continue
      }
      const key = badgeKey(target.repositoryId, target.path)
      if (read.has(key) || !target.isVisible()) continue
      read.add(key)
      const state = await this.readState(target, key)
      if (generation !== this.generation || this.destroyed) return
      this.lastKnown.set(key, state)
      for (const candidate of this.targets) {
        const matches = badgeKey(candidate.repositoryId, candidate.path) === key
        if (matches && candidate.isCurrent()) candidate.show(state)
      }
    }
  }

  private async readState(target: GitBadgeTarget, key: string): Promise<GitBadgeState> {
    try {
      return await this.read(target.repositoryId, target.path)
    } catch {
      // A failed read (slow repository, ownership error, index mid-write)
      // never renders as clean: keep the last status, else "unavailable".
      return this.lastKnown.get(key) ?? UNAVAILABLE
    }
  }

  private schedule(delayMs: number): void {
    if (this.destroyed) return
    const dueAt = Date.now() + delayMs
    if (this.timer !== undefined && this.timerDueAt <= dueAt) return
    this.clearTimer()
    this.timerDueAt = dueAt
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.check()
    }, delayMs)
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }
}

/**
 * Idear-managed repositories sync through their own engine, and a repository
 * without a usable upstream has nothing to fetch.
 */
export function isBackgroundFetchable(state: GitBadgeState | undefined): boolean {
  if (state?.kind !== "repository") return false
  if (state.idearManaged || state.syncUnavailable) return false
  return state.ahead !== undefined || state.behind !== undefined
}

/** Focus and becoming visible both trigger a check, until `signal` aborts. */
export function bindGitBadgeTriggers(checker: GitBadgeChecker, signal: AbortSignal): void {
  window.addEventListener("focus", () => void checker.check(), {signal})
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void checker.check()
  }, {signal})
}

function badgeKey(repositoryId: string, path: string): string {
  return `${repositoryId}\0${path}`
}

const CHANGE_DESCRIPTIONS: Record<GitChanges | "unavailable", string> = {
  clean: "no local changes",
  modified: "uncommitted changes",
  untracked: "new untracked files only",
  conflicted: "merge conflicts",
  unavailable: "status unavailable",
}

export const NOT_IN_GIT_REPOSITORY = "Not in a Git repository"

/** Everything the tone and arrows say, for the tooltip and accessible label. */
export function gitBadgeDescription(state: GitBadgeState): string {
  if (state.kind === "none") return NOT_IN_GIT_REPOSITORY
  if (state.kind === "unavailable") return `Git repository · ${CHANGE_DESCRIPTIONS.unavailable}`
  const parts = ["Git repository", CHANGE_DESCRIPTIONS[state.changes]]
  if (state.ahead) parts.push(`${commitCount(state.ahead)} to push`)
  if (state.behind) parts.push(`${commitCount(state.behind)} to pull (as of last fetch)`)
  return parts.join(" · ")
}

function commitCount(count: number): string {
  return `${count} commit${count === 1 ? "" : "s"}`
}

/** An empty badge; it stays hidden until a status arrives. */
export function createGitBadgeElement(): HTMLElement {
  const badge = document.createElement("span")
  badge.className = "workspace-git-badge"
  badge.setAttribute("role", "img")
  badge.hidden = true
  return badge
}

export function showGitBadge(badge: HTMLElement, state: GitBadgeState): void {
  if (state.kind === "none") {
    badge.hidden = true
    badge.replaceChildren()
    return
  }
  const changes = state.kind === "unavailable" ? "unavailable" : state.changes
  const description = gitBadgeDescription(state)
  badge.hidden = false
  badge.dataset.changes = changes
  badge.title = description
  badge.setAttribute("aria-label", description)
  const arrows = state.kind === "repository" ? syncArrows(state.ahead, state.behind) : ""
  const sync = document.createElement("span")
  sync.className = "workspace-git-sync"
  sync.setAttribute("aria-hidden", "true")
  sync.textContent = arrows
  badge.replaceChildren(badgeIcon(badge), ...(arrows ? [sync] : []))
  describeSyncing(badge)
}

/** While a sync runs, the badge shows a turning cycle in place of the Git logo. */
export function setGitBadgeSyncing(badge: HTMLElement, syncing: boolean): void {
  if (syncing) badge.dataset.syncing = "true"
  else delete badge.dataset.syncing
  badge.firstElementChild?.replaceWith(badgeIcon(badge))
  describeSyncing(badge)
}

function badgeIcon(badge: HTMLElement): SVGSVGElement {
  if (badge.dataset.syncing === "true") return createOutlineIcon(CYCLE_ICON, "workspace-git-syncing")
  return createGitLogo()
}

const SYNCING_SUFFIX = " · Syncing…"

function describeSyncing(badge: HTMLElement): void {
  const base = badge.title.endsWith(SYNCING_SUFFIX) ? badge.title.slice(0, -SYNCING_SUFFIX.length) : badge.title
  const description = badge.dataset.syncing === "true" ? `${base}${SYNCING_SUFFIX}` : base
  badge.title = description
  badge.setAttribute("aria-label", description)
}

function syncArrows(ahead = 0, behind = 0): string {
  const parts: string[] = []
  if (ahead > 0) parts.push(`↑${ahead}`)
  if (behind > 0) parts.push(`↓${behind}`)
  return parts.join(" ")
}

// Git logo by Jason Long, licensed under CC BY 3.0
// (https://creativecommons.org/licenses/by/3.0/). Path data from Simple Icons.
// See docs/third-party-notices.md.
const GIT_LOGO_PATH = "M23.546 10.93L13.067.452c-.604-.603-1.582-.603-2.188 0L8.708 2.627l2.76 2.76c.645-.215 1.379-.07 1.889.441.516.515.658 1.258.438 1.9l2.658 2.66c.645-.223 1.387-.078 1.9.435.721.72.721 1.884 0 2.604-.719.719-1.881.719-2.6 0-.539-.541-.674-1.337-.404-1.996L12.86 8.955v6.525c.176.086.342.203.488.348.713.721.713 1.883 0 2.6-.719.721-1.889.721-2.609 0-.719-.719-.719-1.879 0-2.598.182-.18.387-.316.605-.406V8.835c-.217-.091-.424-.222-.6-.401-.545-.545-.676-1.342-.396-2.009L7.636 3.7.45 10.881c-.6.605-.6 1.584 0 2.189l10.48 10.477c.604.604 1.582.604 2.186 0l10.43-10.43c.605-.603.605-1.582 0-2.187"
const SVG_NAMESPACE = "http://www.w3.org/2000/svg"

export function createGitLogo(className = "workspace-git-logo"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, "svg")
  svg.classList.add(className)
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "currentColor")
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("focusable", "false")
  const path = document.createElementNS(SVG_NAMESPACE, "path")
  path.setAttribute("d", GIT_LOGO_PATH)
  svg.append(path)
  return svg
}

// Outline glyphs in the sidebar icon style (24×24, 1.75 round stroke),
// drawn for this project. The menu uses the outline mark, as macOS menus do;
// rows keep the filled logo.
const circle = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`
const GIT_OUTLINE_PATHS = [
  "M10.6 3.4a2 2 0 0 1 2.8 0l7.2 7.2a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0l-7.2-7.2a2 2 0 0 1 0-2.8z",
  "M8.6 6.2l2.2 2.2", "M12 9.8v4.5", "M13 9.4l1.3 1.3",
  circle(12, 8.4, 1.4), circle(12, 15.7, 1.4), circle(15.2, 11.6, 1.4),
]
const CYCLE_PATHS = ["M5 12a7 7 0 0 1 12-4.95", "M17.5 3.5v4h-4", "M19 12a7 7 0 0 1-12 4.95", "M6.5 20.5v-4h4"]
const toOutline = (paths: string[]): OutlineIconElement[] => paths.map(d => ["path", {d}])
const GIT_OUTLINE_ICON = toOutline(GIT_OUTLINE_PATHS)
const CYCLE_ICON = toOutline(CYCLE_PATHS)

export function createGitOutlineIcon(className: string): SVGSVGElement {
  return createOutlineIcon(GIT_OUTLINE_ICON, className)
}

/** Raw RGBA accepted by Tauri's native menu icons without image-decoding features. */
export interface NativeMenuIcon {
  rgba: number[]
  width: number
  height: number
}

const gitLogoIcons = new Map<string, NativeMenuIcon | null>()

/**
 * The outline Git mark rasterized for a native menu item, or null if no
 * canvas is available.
 *
 * AppKit would tint a template image itself, but Tauri/muda never mark
 * custom menu icons as templates. The icon is therefore drawn in the menu's
 * label colour for the current appearance, dimmed like disabled text.
 * Known gap: in light mode a highlighted row keeps a dark icon.
 */
export function gitLogoMenuIcon(options: {disabled?: boolean} = {}, size = 32): NativeMenuIcon | null {
  const dark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
  const color = `rgb(${dark ? "255 255 255" : "0 0 0"} / ${options.disabled ? 0.25 : 0.85})`
  const cached = gitLogoIcons.get(color)
  if (cached !== undefined) return cached
  let icon: NativeMenuIcon | null = null
  try {
    const canvas = document.createElement("canvas")
    canvas.width = size
    canvas.height = size
    const context = canvas.getContext("2d")
    if (context) {
      context.scale(size / 24, size / 24)
      context.strokeStyle = color
      context.lineWidth = 1.75
      context.lineCap = "round"
      context.lineJoin = "round"
      for (const d of GIT_OUTLINE_PATHS) context.stroke(new Path2D(d))
      icon = {rgba: Array.from(context.getImageData(0, 0, size, size).data), width: size, height: size}
    }
  } catch {
    // Without a rasterized icon the native item still works, just without the logo.
  }
  gitLogoIcons.set(color, icon)
  return icon
}
