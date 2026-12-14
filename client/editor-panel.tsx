import {useEffect, useRef, useState, type ComponentType, type RefAttributes} from "react"
import {Linking, Platform, Text, View} from "react-native"
import * as paseoClient from "@getpaseo/plugin/client"
import {useAgents, useRpc, useWorkspace, useWorkspaceLayout, type PluginFilePanelProps, type PluginWorkspacePanelProps} from "@getpaseo/plugin/client"
import * as paseoUi from "@getpaseo/plugin/client/ui"
import {z} from "zod"
import {editorOperation, syncArgs, syncRpc, workspaceRpc} from "../shared/editor-rpc"
import {editorHtml} from "./build/editor-html"
import {showSelectionChat} from "./selection-layout"
import {WebFrame} from "./web-frame"

// HtmlFrame is an optional SDK capability while 0.19.2 apps are supported.
interface FrameHandle {postMessage(value: unknown): void}
interface FrameProps {
  html: string
  fill: boolean
  autoHeight: false
  onMessage(value: unknown): void
  onError(event: {message: string}): void
}
const {HtmlFrame} = paseoUi as typeof paseoUi & {HtmlFrame?: ComponentType<FrameProps & RefAttributes<FrameHandle>>}

// openExternalUrl applies Paseo's link policy; older SDKs lack it.
const {openExternalUrl} = paseoClient as typeof paseoClient & {openExternalUrl?: (url: string) => Promise<void>}
const externalUrl = z.string().max(4096).refine(value => {
  try {return ["http:", "https:", "mailto:"].includes(new URL(value).protocol)} catch {return false}
}, "Only web and mailto links open from the editor")

/** Paseo wraps handler errors as "Request failed: … requestType=… code=…". Show the reason only. */
function reason(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.replace(/^Request failed:\s*/, "").replace(/\s*requestType=\S+(\s+code=\S+)?\s*$/, "")
}

const frameRequest = z.object({
  type: z.literal("request"), id: z.number().int().positive(),
  method: z.string(), args: z.record(z.string(), z.unknown()),
})

const editorState = z.object({initialPath: z.string().nullable(), documentPath: z.string().nullable()})
const sendResult = z.object({status: z.string(), agentId: z.string().min(1).optional()})
type FrameContext = Pick<PluginWorkspacePanelProps, "theme" | "tab">
function EditorFrame({hostId, workspaceId, path, theme, compact, tab}: FrameContext & {hostId: string; workspaceId: string; path?: string; compact: boolean}) {
  const frame = useRef<FrameHandle>(null)
  const ready = useRef(false)
  const {colors} = theme
  useEffect(() => {
    if (ready.current) frame.current?.postMessage({type: "appearance", colors, compact})
  }, [colors, compact])
  const [error, setError] = useState("")
  const query = useRpc(workspaceRpc)
  const sync = useRpc(syncRpc)

  const layout = useWorkspaceLayout(workspaceId)
  // "closed" means only that the session is not loaded; Paseo resumes it on the next message.
  const agentsByName = useAgents({
    hosts: [hostId],
    where: agent => agent.workspaceId === workspaceId && !agent.background,
    groupBy: agent => agent.title?.trim() || agent.provider,
  })

  const currentAgents = useRef(agentsByName)
  currentAgents.current = agentsByName
  function requireAgent(agentId: string) {
    if (!currentAgents.current.some(group => group.items.some(agent => agent.id === agentId))) {
      throw new Error("This agent is no longer available in this workspace.")
    }
  }

  async function onMessage(message: unknown) {
    if (message === "idear-ready") {
      ready.current = true
      frame.current?.postMessage({type: "appearance", colors, compact})
      const stored = editorState.safeParse(tab.state)
      const documentPath = stored.success && stored.data.initialPath === (path ?? null) ? stored.data.documentPath : null
      frame.current?.postMessage({type: "open", path: documentPath ?? path})
      return
    }
    if (typeof message === "object" && message && "type" in message && message.type === "modified" &&
        "dirty" in message && typeof message.dirty === "boolean") {
      tab.setModified(message.dirty)
      return
    }
    if (typeof message === "object" && message && "type" in message && message.type === "documentOpened" &&
        "path" in message && (typeof message.path === "string" || message.path === null)) {
      tab.setState({initialPath: path ?? null, documentPath: message.path})
      return
    }
    const request = frameRequest.safeParse(message)
    if (!request.success) return
    const {id, method, args} = request.data
    try {
      if (method === "listAgents") {
        const agents = agentsByName.flatMap(group => group.items.map(agent => ({id: agent.id, name: group.key})))
        frame.current?.postMessage({id, result: agents})
        return
      }
      if (method === "openUrl") {
        const {url} = z.object({url: externalUrl}).parse(args)
        await (openExternalUrl ? openExternalUrl(url) : Linking.openURL(url))
        frame.current?.postMessage({id, result: null})
        return
      }
      if (method === "openAgent") {
        const {agentId} = z.object({agentId: z.string().min(1)}).parse(args)
        requireAgent(agentId)
        layout.open({panelId: "paseo/agent", params: {agentId}})
        frame.current?.postMessage({id, result: null})
        return
      }
      if (method === "submitSelection") {
        const operation = editorOperation.parse({method, args})
        const result = sendResult.parse(await query({workspaceId, operation}))
        let status = result.status
        if (result.agentId && frame.current) {
          try {
            showSelectionChat(layout, tab.id, result.agentId, compact)
          } catch {
            // Delivery succeeded. A layout failure must never invite a duplicate send.
            status += " Open the agent’s conversation to continue."
          }
        }
        frame.current?.postMessage({id, result: {status}})
        return
      }
      const result = method === "syncDocument"
        ? await sync({workspaceId, args: syncArgs.parse(args)})
        : await query({workspaceId, operation: editorOperation.parse({method, args})})
      frame.current?.postMessage({id, result})
    } catch (cause) {
      frame.current?.postMessage({id, error: reason(cause)})
    }
  }
  return <View style={{flex: 1, backgroundColor: colors.surface0}}>
    {error ? <Text accessibilityRole="alert" style={{color: colors.statusDanger}}>{error}</Text> : null}
    {HtmlFrame
      ? <HtmlFrame ref={frame} html={editorHtml} fill autoHeight={false} onMessage={onMessage}
          onError={event => setError(event.message)} />
      : Platform.OS === "web"
        ? <WebFrame ref={frame} html={editorHtml} onMessage={onMessage}/>
        : <Text style={{color: colors.foregroundMuted}}>This mobile client needs a Paseo build with HtmlFrame to open Idear Editor.</Text>}
  </View>
}

export function WorkspaceEditor({host, workspaceId, theme, layout, tab}: PluginWorkspacePanelProps) {
  return <EditorFrame key={workspaceId} hostId={host.id} workspaceId={workspaceId} tab={tab} theme={theme} compact={layout.compact}/>
}

export function FileEditor({host, workspaceId, file, theme, layout, tab}: PluginFilePanelProps) {
  const directory = useWorkspace(workspaceId, workspace => workspace.directory)
  const color = theme.colors.foreground
  if (!directory) return <Text style={{color}}>Workspace unavailable.</Text>
  const prefix = directory.replaceAll("\\", "/").replace(/\/$/, "") + "/"
  const fullPath = file.path.replaceAll("\\", "/")
  if (!fullPath.startsWith(prefix)) return <Text style={{color}}>This file is outside the workspace.</Text>
  const path = fullPath.slice(prefix.length)
  return <EditorFrame key={JSON.stringify([workspaceId, path])} hostId={host.id} workspaceId={workspaceId} path={path} tab={tab} theme={theme} compact={layout.compact}/>
}
