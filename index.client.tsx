import type {PluginClientContext} from "@getpaseo/plugin/client"
import {FileEditor, WorkspaceEditor} from "./client/editor-panel"

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "editor", title: "Idear Editor", icon: "NotebookPen", context: "workspace",
    locations: ["workspace", "explorer"],
    Component: WorkspaceEditor,
  })
  client.addCommandCenterItem({
    id: "open-editor", title: "Open Idear Editor", icon: "NotebookPen", context: "workspace",
    onSelect({workspaceLayout}) { workspaceLayout.open({panelId: "editor"}) },
  })
  client.addFilePanel({
    id: "markdown", title: "Idear Editor", icon: "NotebookPen", files: {extensions: ["md"]},
    Component: FileEditor,
  })
  return () => {}
}
