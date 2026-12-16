import assert from "node:assert/strict"
import test from "node:test"
import {history, undo} from "prosemirror-history"
import {EditorState, TextSelection} from "prosemirror-state"
import type {EditorView} from "prosemirror-view"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {SearchQuery, navigateSearch, replaceAllSearchMatches, replaceSearchMatch, search, searchSummary, updateSearch} from "../src/editor/find-replace/search.js"
import {serialize} from "../src/editor/serialize.js"

function editor(source: string, selection = 1) {
  const parsed = parseMarkdown(source)
  let state = EditorState.create({schema, doc: parsed.doc, selection: TextSelection.create(parsed.doc, selection), plugins: [history(), search()]})
  const view = {
    get state() { return state },
    dispatch(transaction: import("prosemirror-state").Transaction) { state = state.applyTransaction(transaction).state },
  } as unknown as EditorView
  return {view, source: () => serialize(state.doc, parsed.sourceOf, parsed.profile).source, state: () => state}
}

test("literal searches span inline mark nodes and navigate with wraparound", () => {
  const doc = editor("Before. **Alpha** al**ph**a beta alpha.\n", 1)
  const query = updateSearch(doc.view, {search: "alpha", replace: "", caseSensitive: false, regexp: false})
  assert.equal(query.valid, true)
  assert.equal(searchSummary(doc.state())?.total, 3)
  assert.equal(navigateSearch(doc.view, "next"), true)
  assert.equal(doc.state().doc.textBetween(doc.state().selection.from, doc.state().selection.to), "Alpha")
  assert.equal(navigateSearch(doc.view, "next"), true)
  assert.equal(doc.state().doc.textBetween(doc.state().selection.from, doc.state().selection.to), "alpha")
  assert.equal(navigateSearch(doc.view, "next"), true)
  assert.equal(doc.state().doc.textBetween(doc.state().selection.from, doc.state().selection.to), "alpha")
  assert.equal(navigateSearch(doc.view, "next"), true)
  assert.equal(doc.state().doc.textBetween(doc.state().selection.from, doc.state().selection.to), "Alpha")
})

test("invalid regular expressions clear highlights and report invalid without throwing", () => {
  const doc = editor("one two\n")
  const query = updateSearch(doc.view, {search: "[", replace: "", caseSensitive: false, regexp: true})
  assert.equal(query.valid, false)
  assert.equal(searchSummary(doc.state())?.total, 0)
  assert.equal(new SearchQuery({search: "", regexp: true}).valid, false)
})

test("regex capture replacement changes source in one undo step and leaves untouched blocks byte-exact", () => {
  const doc = editor("Keep __this__ intact.\r\n\r\ncolor colour color\r\n")
  updateSearch(doc.view, {search: "col(o)r", replace: "shade-$1", caseSensitive: false, regexp: true})
  assert.equal(searchSummary(doc.state())?.total, 2)
  assert.equal(replaceAllSearchMatches(doc.view), true)
  assert.equal(doc.source(), "Keep __this__ intact.\r\n\r\nshade-o colour shade-o\r\n")
  assert.equal(undo(doc.state(), tr => doc.view.dispatch(tr)), true)
  assert.equal(doc.source(), "Keep __this__ intact.\r\n\r\ncolor colour color\r\n")
})

test("replace action replaces the selected match or finds and replaces the next one", () => {
  const doc = editor("alpha beta alpha\n")
  updateSearch(doc.view, {search: "alpha", replace: "gamma", caseSensitive: false, regexp: false})
  assert.equal(replaceSearchMatch(doc.view), true)
  assert.equal(doc.source(), "gamma beta alpha\n")
  assert.equal(replaceSearchMatch(doc.view), true)
  assert.equal(doc.source(), "gamma beta gamma\n")
})

test("search sees code text but opaque source atoms remain protected boundaries", () => {
  const doc = editor("before alpha\n\n```txt\nalpha in code\n```\n\n<!-- alpha stays opaque -->\n\nafter alpha\n")
  updateSearch(doc.view, {search: "alpha", replace: "", caseSensitive: false, regexp: false})
  assert.equal(searchSummary(doc.state())?.total, 3)
  updateSearch(doc.view, {search: "beforealpha", replace: "", caseSensitive: false, regexp: false})
  assert.equal(searchSummary(doc.state())?.total, 0)
})
