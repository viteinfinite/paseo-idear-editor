import {getSearchState, navigateSearch, replaceAllSearchMatches, replaceSearchMatch, searchSummary, selectSearchFrom, updateSearch} from "../editor/find-replace/search.js"
import type {MarkdownSurface} from "../editor/surface.js"
import {mountToolbarIcons} from "../toolbar-icons.js"

interface FindBarOptions {
  /** The bar is inserted before this element, so it never covers a match. */
  before: HTMLElement
  menu: HTMLElement
  canFind(): boolean
  /** Runs a replacement as its own undo step. */
  replace(run: () => void): void
}

/** ⌘F finds; ⌥⌘F also shows the replace row. Ctrl replaces ⌘ off macOS. */
function findShortcut(event: KeyboardEvent): "find" | "replace" | null {
  if (event.isComposing || event.shiftKey || !(event.metaKey || event.ctrlKey) || event.getModifierState("AltGraph")) return null
  // On macOS ⌥F types "ƒ", so the replace shortcut also needs the physical key.
  if (event.altKey) return event.key.toLowerCase() === "f" || event.code === "KeyF" ? "replace" : null
  return event.key.toLowerCase() === "f" ? "find" : null
}

/** Find and replace for the open document, above its content. */
export function mountFindBar(surface: MarkdownSurface, options: FindBarOptions) {
  const {view} = surface
  const bar = document.createElement("section")
  bar.className = "paseo-find"
  bar.setAttribute("role", "search")
  bar.setAttribute("aria-label", "Find and replace in document")
  bar.hidden = true
  bar.innerHTML = `<div class="paseo-find-row"><input type="search" name="find" autocomplete="off" spellcheck="false" aria-label="Find" placeholder="Find">
    <output aria-live="polite"></output>
    <button type="button" data-find="previous" title="Previous match" aria-label="Previous match">↑</button>
    <button type="button" data-find="next" title="Next match" aria-label="Next match">↓</button>
    <button type="button" data-find="close" title="Close" aria-label="Close find">×</button></div>
    <div class="paseo-find-row paseo-find-replace" hidden><input type="text" name="replace" autocomplete="off" spellcheck="false" aria-label="Replace with" placeholder="Replace with">
    <button type="button" data-find="replace">Replace</button><button type="button" data-find="replace-all">Replace all</button></div>
    <div class="paseo-find-row paseo-find-options"><label><input type="checkbox" name="case"> Match case</label><label><input type="checkbox" name="regexp"> Regex</label>
    <button type="button" data-find="toggle-replace" aria-expanded="false">Replace…</button></div>`
  options.before.before(bar)
  const input = (name: string) => bar.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
  const button = (name: string) => bar.querySelector<HTMLButtonElement>(`[data-find="${name}"]`)!
  const find = input("find"), replacement = input("replace"), matchCase = input("case"), regexp = input("regexp")
  const status = bar.querySelector("output")!
  const replaceRow = bar.querySelector<HTMLElement>(".paseo-find-replace")!
  const menuItem = document.createElement("button")
  menuItem.type = "button"
  menuItem.innerHTML = '<span data-toolbar-icon="find"></span>Find and replace'
  mountToolbarIcons(menuItem)
  options.menu.prepend(menuItem)

  let start = 0
  let signature = ""
  /** The match this bar selected. It is not a passage the user chose to discuss. */
  let match: {from: number; to: number} | null = null

  function revealMatch() {
    const {from, to, empty} = view.state.selection
    match = empty ? null : {from, to}
    // ProseMirror ignores scrollIntoView while focus is outside the document.
    if (match) view.dom.querySelector(".ProseMirror-active-search-match")?.scrollIntoView({block: "nearest"})
  }
  function render() {
    const summary = find.value ? searchSummary(view.state) : null
    status.textContent = !summary ? "" : !summary.query.valid ? "Invalid regular expression"
      : summary.total ? `${summary.active || "–"} of ${summary.total}` : "No results"
    status.classList.toggle("error", Boolean(summary && !summary.query.valid))
    const usable = Boolean(summary?.total) && options.canFind()
    for (const name of ["previous", "next", "replace", "replace-all"]) button(name).disabled = !usable
  }
  function applyQuery() {
    const query = updateSearch(view, {search: find.value, replace: replacement.value, caseSensitive: matchCase.checked, regexp: regexp.checked})
    const next = JSON.stringify([find.value, matchCase.checked, regexp.checked])
    if (next !== signature && find.value && selectSearchFrom(view, query, start)) revealMatch()
    signature = next
    render()
  }
  function showReplace(shown: boolean) {
    replaceRow.hidden = !shown
    button("toggle-replace").setAttribute("aria-expanded", String(shown))
    button("toggle-replace").textContent = shown ? "Hide replace" : "Replace…"
  }
  function show(replace: boolean) {
    if (!options.canFind()) return
    const reopened = bar.hidden
    let seeded = false
    if (reopened) {
      const {from, to, empty} = view.state.selection
      start = from
      const text = empty ? "" : view.state.doc.textBetween(from, to, "\n")
      seeded = Boolean(text) && !/[\r\n]/u.test(text)
      if (seeded) find.value = text
      signature = ""
      bar.hidden = false
    }
    showReplace(replace)
    applyQuery()
    const target = replace && find.value && (seeded || !reopened) ? replacement : find
    target.focus()
    target.select()
  }
  function hide() {
    if (bar.hidden) return
    bar.hidden = true
    updateSearch(view, {search: "", replace: "", caseSensitive: false, regexp: false})
    surface.focus()
  }
  function navigate(direction: "next" | "previous") {
    if (!options.canFind()) return
    navigateSearch(view, direction)
    revealMatch()
    render()
  }
  function replace(all: boolean) {
    if (!options.canFind()) return
    options.replace(() => {all ? replaceAllSearchMatches(view) : replaceSearchMatch(view)})
    // Move on, so pressing Replace again handles the following match.
    if (!all) navigateSearch(view, "next")
    revealMatch()
    render()
  }

  for (const field of [find, matchCase, regexp, replacement]) field.addEventListener("input", applyQuery)
  for (const field of [find, replacement]) field.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== "Enter") return
    event.preventDefault()
    navigate(event.shiftKey ? "previous" : "next")
  })
  bar.addEventListener("mousedown", event => {
    // Keep focus in the field while using the buttons.
    if ((event.target as Element).closest("button")) event.preventDefault()
  })
  bar.addEventListener("click", event => {
    const action = (event.target as Element).closest("button")?.dataset.find
    if (action === "close") hide()
    else if (action === "next" || action === "previous") navigate(action)
    else if (action === "replace" || action === "replace-all") replace(action === "replace-all")
    else if (action === "toggle-replace") {
      showReplace(replaceRow.hidden)
      const target = replaceRow.hidden ? find : replacement
      target.focus()
    }
  })
  menuItem.onclick = () => show(true)
  const onKey = (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null
    // The raw source inspector is a plain text field with its own content.
    if (target?.closest(".paseo-source")) return
    const shortcut = findShortcut(event)
    const again = !bar.hidden && !event.altKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g"
    const close = !bar.hidden && event.key === "Escape" && !event.isComposing && (bar.contains(target) || view.dom.contains(target))
    if (!shortcut && !again && !close) return
    event.preventDefault()
    event.stopImmediatePropagation()
    if (shortcut) show(shortcut === "replace")
    else if (again) navigate(event.shiftKey ? "previous" : "next")
    else hide()
  }
  document.addEventListener("keydown", onKey, true)

  return {
    /** Call after edits, selection changes and source replacement. */
    refresh() {
      const {from, to} = view.state.selection
      if (match && (match.from !== from || match.to !== to)) match = null
      if (bar.hidden) return
      // Replacing the source recreates the editor state without the query.
      if (find.value && getSearchState(view.state)?.query.search !== find.value) applyQuery()
      else render()
    },
    selected: (from: number, to: number) => match?.from === from && match.to === to,
    setInert(value: boolean) {bar.inert = value; menuItem.disabled = value},
    destroy() {
      document.removeEventListener("keydown", onKey, true)
      menuItem.remove()
      bar.remove()
    },
  }
}
