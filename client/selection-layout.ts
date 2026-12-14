import type {PluginWorkspaceLayout} from "@getpaseo/plugin/client"

/** Opening a chat can reuse a tab in Explorer, even with an explicit placement.
 * Put it in the main pane before moving the editor, so that pane stays open. */
export function showSelectionChat(layout: PluginWorkspaceLayout, editorTabId: string, agentId: string, compact: boolean) {
  const state = layout.get()
  const editorPane = state.panes.find(pane => pane.tabIds.includes(editorTabId))
  const mainPaneId = editorPane?.kind === "main" ? editorPane.id : state.focusedPaneId
  const placement = mainPaneId ? {type: "pane" as const, paneId: mainPaneId} : {type: "focused" as const}
  const chat = layout.open({panelId: "paseo/agent", params: {agentId}}, {placement})
  if (chat.paneId !== null && chat.paneId !== mainPaneId) layout.move(chat.tabId, placement)
  if (editorPane?.kind !== "explorer") layout.move(editorTabId, {type: "explorer"})
  if (compact || chat.paneId === null) layout.explorer.hide()
  else layout.explorer.show()
  layout.focus(chat.tabId)
}
