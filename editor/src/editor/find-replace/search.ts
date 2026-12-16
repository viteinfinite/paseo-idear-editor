import {closeHistory} from "prosemirror-history"
import {EditorState, TextSelection, type Command} from "prosemirror-state"
import {findNext, findPrev, getSearchState, replaceAll, replaceCurrent, search, setSearchState, SearchQuery} from "prosemirror-search"
import type {EditorView} from "prosemirror-view"
import {cellAtResolved} from "../table/cells.js"
import {isFrontmatter} from "../frontmatter/source.js"

export {SearchQuery, getSearchState, search, setSearchState}
export type FindReplaceOptions = Pick<SearchQuery, "search" | "replace" | "caseSensitive" | "regexp">

export function updateSearch(view: EditorView, options: FindReplaceOptions): SearchQuery {
  const query = new SearchQuery({...options, literal: !options.regexp, filter: editableSearchResult})
  view.dispatch(setSearchState(view.state.tr, query))
  return query
}

function editableSearchResult(state: EditorState, result: {from: number; to: number}): boolean {
  const cell = cellAtResolved(state.doc.resolve(result.from))
  return !cell || !isFrontmatter(cell.node) || cell.row > 0
}

export function navigateSearch(view: EditorView, direction: "next" | "previous"): boolean {
  return run(view, direction === "next" ? findNext : findPrev)
}

export function selectSearchFrom(view: EditorView, query: SearchQuery, position: number): boolean {
  if (!query.valid) return false
  const start = Math.min(position, view.state.doc.content.size)
  const match = query.findNext(view.state, start) ?? query.findNext(view.state, 0, start)
  if (!match) return false
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, match.from, match.to)).scrollIntoView())
  return true
}

/** Replace the selected match, or select and replace the next match when focus is in the panel. */
export function replaceSearchMatch(view: EditorView): boolean {
  const searchState = getSearchState(view.state)
  if (!searchState?.query.valid) return false
  const {from, to} = view.state.selection
  const selected = searchState.query.findNext(view.state, from, Math.min(to, view.state.doc.content.size))
  if (selected && selected.from === from && selected.to === to) return run(view, replaceCurrent)
  if (!navigateSearch(view, "next")) return false
  return run(view, replaceCurrent)
}

/** Replace all matches in one isolated history event, keeping a single undo step. */
export function replaceAllSearchMatches(view: EditorView): boolean {
  let changed = false
  const dispatch = (tr: import("prosemirror-state").Transaction) => {
    if (tr.docChanged) changed = true
    view.dispatch(tr)
  }
  dispatch(closeHistory(view.state.tr))
  const applied = replaceAll(view.state, dispatch)
  if (changed) dispatch(closeHistory(view.state.tr))
  return applied && changed
}

export function searchSummary(state: EditorState): {query: SearchQuery; total: number; active: number} | null {
  const current = getSearchState(state)
  if (!current) return null
  const {query} = current
  if (!query.valid) return {query, total: 0, active: 0}
  let total = 0, active = 0
  for (let pos = current.range?.from ?? 0, end = current.range?.to ?? state.doc.content.size;;) {
    const match = query.findNext(state, pos, end)
    if (!match) break
    total += 1
    if (match.from === state.selection.from && match.to === state.selection.to) active = total
    pos = Math.max(match.to, pos + 1)
  }
  return {query, total, active}
}

function run(view: EditorView, command: Command): boolean {
  return command(view.state, transaction => view.dispatch(transaction), view)
}
