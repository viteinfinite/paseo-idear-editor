/**
 * A secret on the editor's own copied HTML. prosemirror-view re-parses
 * clipboard HTML even for pastes inside the editor, so the stamp is what tells
 * the editor's HTML apart from other HTML. It is shared by this origin's tabs
 * and survives reloads through `localStorage`, rotating daily (yesterday's
 * stamp is still accepted, so a copy made just before midnight pastes); without
 * storage it lasts one page load. Other pages cannot read it unless the user
 * pastes the editor's HTML into them.
 */
export const CLIPBOARD_STAMP = "data-md-clipboard"

export const STAMP_STORAGE_KEY = "idear.markdown-editor.clipboard-stamp"
const DAY_MS = 86_400_000
const STAMP = /^[\da-f]{32}$/u

type StampStorage = Pick<Storage, "getItem" | "setItem">

interface Stamps {
  /** Written on copies. */
  current: string
  /** Accepted on paste. */
  accepted: readonly string[]
}

function randomStamp(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const pageStamp = randomStamp()

/** The stamps for `day` in `storage`, rotating (and storing) them when the day changed. */
export function stampsFor(storage: StampStorage, day: number): Stamps {
  let stored: {value?: unknown; day?: unknown; previous?: unknown} = {}
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STAMP_STORAGE_KEY) ?? "{}")
    if (parsed && typeof parsed === "object") stored = parsed
  } catch { /* rewritten below */ }
  const valid = (value: unknown): value is string => typeof value === "string" && STAMP.test(value)
  if (valid(stored.value) && stored.day === day) {
    return {current: stored.value, accepted: valid(stored.previous) ? [stored.value, stored.previous] : [stored.value]}
  }
  const previous = valid(stored.value) && stored.day === day - 1 ? stored.value : null
  const current = randomStamp()
  storage.setItem(STAMP_STORAGE_KEY, JSON.stringify({value: current, day, previous}))
  return {current, accepted: previous ? [current, previous] : [current]}
}

/** Read on each use, so a tab sees a stamp another tab stored or rotated after this one loaded. */
function sessionStamps(): Stamps {
  try {
    return stampsFor(globalThis.localStorage, Math.floor(Date.now() / DAY_MS))
  } catch {
    return {current: pageStamp, accepted: [pageStamp]}
  }
}

export function stampClipboardElement(element: Element): void {
  element.setAttribute(CLIPBOARD_STAMP, sessionStamps().current)
}

export function copiedByEditor(element: Pick<Element, "getAttribute">): boolean {
  const stamp = element.getAttribute(CLIPBOARD_STAMP)
  return stamp !== null && sessionStamps().accepted.includes(stamp)
}
