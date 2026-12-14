import {applyAppearance} from "./appearance"
import {mountPaseoEditor} from "idear-editor-src/src/paseo/editor"
import type {PaseoRpc} from "idear-editor-src/src/paseo/document"

let port: MessagePort | undefined
function post(value: unknown) {
  if (port) port.postMessage(value)
  else window.parent.postMessage(value, "*")
}

let nextId = 0
const pending = new Map<number, {resolve: (result: unknown) => void; reject: (error: Error) => void}>()
const rpc: PaseoRpc = <T>(method: string, args: Record<string, unknown>) => new Promise<T>((resolve, reject) => {
  const id = ++nextId
  const message = {type: "request", id, method, args}
  if (new TextEncoder().encode(JSON.stringify(message)).length > 4 * 1024 * 1024) {
    reject(new Error("This edit exceeds Paseo’s 4 MB frame message limit"))
    return
  }
  const timer = setTimeout(() => {
    pending.delete(id)
    reject(new Error("Paseo did not acknowledge the request. Check the daemon connection."))
  }, 30_000)
  pending.set(id, {
    resolve(value) {clearTimeout(timer); resolve(value as T)},
    reject(error) {clearTimeout(timer); reject(error)},
  })
  post(message)
})
let close: (() => void) | undefined
function receive(data: {type?: string; id?: number; path?: string; colors?: unknown; compact?: boolean; result?: unknown; error?: string}) {
  if (!data) return
  if (data.type === "appearance") {
    applyAppearance(data.colors, data.compact === true)
    return
  }
  if (data.type === "open" && !close) {
    close = mountPaseoEditor(document.getElementById("editor")!, rpc, data.path, dirty => post({type: "modified", dirty}),
      path => post({type: "documentOpened", path}))
    return
  }
  if (typeof data.id !== "number") return
  const request = pending.get(data.id)
  if (!request) return
  pending.delete(data.id)
  if (typeof data.error === "string") request.reject(new Error(data.error))
  else request.resolve(data.result)
}
window.addEventListener("pagehide", () => close?.(), {once: true})
const token = document.querySelector<HTMLMetaElement>('meta[name="idear-frame-token"]')?.content
if (token) {
  // A private port stays with this document even if the iframe navigates.
  const channel = new MessageChannel()
  port = channel.port1
  port.onmessage = event => receive(event.data)
  const preventNavigation = (event: Event) => {
    if (event.target instanceof Element && event.target.closest("a[href],area[href]")) event.preventDefault()
  }
  document.addEventListener("click", preventNavigation, true)
  document.addEventListener("auxclick", preventNavigation, true)
  window.parent.postMessage({type: "idear-ready", token}, "*", [channel.port2])
} else {
  window.addEventListener("message", event => {
    if (event.source === window.parent) receive(event.data)
  })
  post("idear-ready")
}
