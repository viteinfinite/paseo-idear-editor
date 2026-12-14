import assert from "node:assert/strict"
import test from "node:test"
import {showSelectionChat} from "../client/selection-layout.ts"

function layout(editorPane, chatPane) {
  const calls = []
  const pane = id => ({id, kind: id === "explorer" ? "explorer" : "main", tabIds: id === editorPane ? ["editor"] : []})
  return {
    calls,
    get: () => ({panes: ["main", "second", "explorer"].map(pane), focusedPaneId: "main"}),
    open(target, options) {calls.push(["open", target, options]); return {tabId: "chat", paneId: chatPane}},
    move(tabId, placement) {calls.push(["move", tabId, placement]); return {tabId, paneId: placement.paneId}},
    focus(id) {calls.push(["focus", id])},
    explorer: {hide() {calls.push(["hide"])}, show() {calls.push(["show"])}},
  }
}

test("a reused chat in Explorer takes the editor's original main pane before the editor moves", () => {
  const workspace = layout("second", "explorer")
  showSelectionChat(workspace, "editor", "reviewer", false)
  const placement = {type: "pane", paneId: "second"}
  assert.deepEqual(workspace.calls, [
    ["open", {panelId: "paseo/agent", params: {agentId: "reviewer"}}, {placement}],
    ["move", "chat", placement], ["move", "editor", {type: "explorer"}], ["show"], ["focus", "chat"],
  ])
})

test("an editor already in Explorer stays in place and the existing main chat gets focus", () => {
  const workspace = layout("explorer", "main")
  showSelectionChat(workspace, "editor", "reviewer", false)
  assert.deepEqual(workspace.calls.slice(1), [["show"], ["focus", "chat"]])
})

test("compact panels and overlay chats keep Explorer accessible with chat in front", () => {
  for (const [compact, chatPane] of [[true, "main"], [false, null]]) {
    const workspace = layout("main", chatPane)
    showSelectionChat(workspace, "editor", "reviewer", compact)
    assert.deepEqual(workspace.calls.slice(1), [["move", "editor", {type: "explorer"}], ["hide"], ["focus", "chat"]])
  }
})
