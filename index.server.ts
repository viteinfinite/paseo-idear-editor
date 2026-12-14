import type {PluginServerContext} from "@getpaseo/plugin/server"
import {syncRpc, workspaceRpc} from "./shared/editor-rpc"
import {createWorkspace} from "./server/workspace.mjs"
import {createDocumentRooms} from "./server/document-rooms.mjs"
import {submitSelection} from "./server/submit-selection.mjs"
import {createDiscussions} from "./server/discussions.mjs"

export default function contribute(server: PluginServerContext) {
  const discussions = createDiscussions()
  const rooms = createDocumentRooms()
  server.handle(syncRpc, async ({workspaceId, args}, {paseo}) => {
    const workspace = await paseo.workspaces.ref(workspaceId).refresh()
    if (!workspace?.workspaceDirectory) throw new Error("Paseo workspace is unavailable")
    return rooms.sync(workspace.workspaceDirectory, args)
  })
  server.handle(workspaceRpc, async ({workspaceId, operation}, {paseo}) => {
    const workspace = await paseo.workspaces.ref(workspaceId).refresh()
    if (!workspace?.workspaceDirectory) throw new Error("Paseo workspace is unavailable")
    const files = createWorkspace(workspace.workspaceDirectory)
    switch (operation.method) {
      case "listColleagues": return discussions.listColleagues(workspaceId)
      case "registerColleague": return discussions.registerColleague(workspaceId, operation.args)
      case "listDiscussions": return discussions.listDiscussions(workspaceId, operation.args)
      case "submitSelection": return submitSelection(workspaceId, files, discussions, paseo.agents, operation.args)
      case "postDiscussion": return discussions.postDiscussion(workspaceId, files, operation.args)
      case "index": return files.index()
      case "createDatabase": return files.createDatabase(operation.args)
      case "listDatabase": return files.listDatabase(operation.args.directoryPath)
      case "updateRecord": return files.updateRecord(operation.args)
      case "createRecord": return files.createRecord(operation.args)
    }
  })
  return () => discussions.close()
}
