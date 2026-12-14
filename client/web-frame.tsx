import {forwardRef, useEffect, useImperativeHandle, useRef} from "react"
import {View} from "react-native"

// Released 0.19.2 web clients can host the editor through a browser frame.
// Native clients take the SDK HtmlFrame path in editor-panel.
export const WebFrame = forwardRef(function WebFrame(
  {html, onMessage}: {html: string; onMessage(message: unknown): void},
  ref: React.ForwardedRef<{postMessage(value: unknown): void}>,
) {
  const parent = useRef<HTMLDivElement | null>(null)
  const port = useRef<MessagePort | null>(null)
  const receive = useRef(onMessage)
  receive.current = onMessage
  useImperativeHandle(ref, () => ({
    postMessage(value) {port.current?.postMessage(value)},
  }), [])
  useEffect(() => {
    const host = parent.current
    if (!host) return
    const iframe = document.createElement("iframe")
    iframe.title = "Idear Editor"
    iframe.sandbox.add("allow-scripts")
    iframe.referrerPolicy = "no-referrer"
    iframe.style.cssText = "width:100%;height:100%;flex:1;border:0"
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), n => n.toString(16).padStart(2, "0")).join("")
    const policy = "default-src 'none'; script-src 'nonce-" + token + "'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'"
    iframe.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + policy +
      '"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="idear-frame-token" content="' +
      token + '">' + html.replace("<script>", '<script nonce="' + token + '">')
    function onEvent(event: MessageEvent) {
      if (port.current || event.source !== iframe.contentWindow || event.data?.type !== "idear-ready" ||
          event.data.token !== token || event.ports.length !== 1) return
      port.current = event.ports[0]!
      port.current.onmessage = message => receive.current(message.data)
      receive.current("idear-ready")
    }
    window.addEventListener("message", onEvent)
    host.appendChild(iframe)
    return () => {
      window.removeEventListener("message", onEvent)
      iframe.remove()
      port.current?.close()
      port.current = null
    }
  }, [html])
  return <View style={{flex: 1}} ref={element => {parent.current = element as unknown as HTMLDivElement}}/>
})
