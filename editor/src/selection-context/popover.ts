import type {SelectionSnapshot} from "./types.js"
import "./style.css"

export function mountSelectionPopover(options: {
  editorShell: HTMLElement
  viewport?: HTMLElement
  menu: HTMLElement
  textarea: HTMLTextAreaElement
  captureSelection?(range: Range): SelectionSnapshot | null
  onOpen(snapshot: SelectionSnapshot): void
  onDismiss(): void
}) {
  const {menu, textarea, editorShell} = options
  const highlights = document.createElement("div")
  highlights.className = "selection-context-highlights"
  highlights.setAttribute("aria-hidden", "true")
  menu.hidden = true
  document.body.append(menu, highlights)
  const controller = new AbortController()
  const {signal} = controller
  let snapshot: SelectionSnapshot | null = null
  let dismissed: SelectionSnapshot | null = null
  let selecting = false
  let frame = 0

  function dismiss() {
    if (snapshot) dismissed = snapshot
    snapshot = null
    menu.hidden = true
    textarea.value = ""
    highlights.replaceChildren()
    options.onDismiss()
  }
  function dismissAndFocus() {
    const editor = snapshot?.range.startContainer.parentElement?.closest<HTMLElement>(".ProseMirror")
    dismiss()
    editor?.focus({preventScroll: true})
  }
  function position() {
    if (!snapshot) return
    if (!snapshot.range.startContainer.isConnected || !snapshot.isCurrent()) {dismiss(); return}
    const rect = snapshot.range.getBoundingClientRect()
    const viewport = options.viewport?.getBoundingClientRect()
    const top = Math.max(0, viewport?.top ?? 0)
    const bottom = Math.min(innerHeight, viewport?.bottom ?? innerHeight)
    if (rect.bottom < top || rect.top > bottom) {dismiss(); return}
    if (viewport) menu.style.maxHeight = Math.max(1, bottom - top - 24) + "px"
    const {offsetWidth: width, offsetHeight: height} = menu
    const above = rect.top - height - 12
    menu.style.left = Math.max(12, Math.min(innerWidth - width - 12, rect.left + rect.width / 2 - width / 2)) + "px"
    menu.style.top = Math.max(top + 12, above >= top + 12 ? above : Math.min(bottom - height - 12, rect.bottom + 12)) + "px"
    highlights.replaceChildren()
    for (const part of snapshot.range.getClientRects()) {
      const mark = document.createElement("span")
      mark.style.cssText = `left:${part.left}px;top:${part.top}px;width:${part.width}px;height:${part.height}px`
      highlights.append(mark)
    }
  }
  function sameRange(a: Range, b: Range) {
    return a.startContainer === b.startContainer && a.startOffset === b.startOffset &&
      a.endContainer === b.endContainer && a.endOffset === b.endOffset
  }
  function capture() {
    frame = 0
    if (selecting || menu.contains(document.activeElement)) return
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) {dismiss(); return}
    const range = selection.getRangeAt(0)
    const editor = range.startContainer.parentElement?.closest(".ProseMirror")
    if (!editor || !editorShell.contains(editor) || !editor.contains(range.endContainer)) {dismiss(); return}
    const next = options.captureSelection ? options.captureSelection(range) : {
      range: range.cloneRange(), text: selection.toString(), isCurrent: () => editor.isConnected,
    }
    if (!next?.text.trim()) {dismiss(); return}
    if (dismissed?.isCurrent() && dismissed.text === next.text && (
      sameRange(dismissed.range, range) || (next.from !== undefined && next.from === dismissed.from && next.to === dismissed.to)
    )) return
    if (snapshot?.isCurrent() && snapshot.text === next.text && sameRange(snapshot.range, range)) {position(); return}
    if (snapshot) dismiss()
    dismissed = null
    snapshot = next
    menu.hidden = false
    options.onOpen(next)
    position()
  }
  function scheduleCapture() {
    if (!frame) frame = requestAnimationFrame(capture)
  }
  document.addEventListener("pointerdown", event => {
    if (menu.contains(event.target as Node)) return
    selecting = true
    dismiss()
    if (editorShell.contains(event.target as Node)) dismissed = null
  }, {capture: true, signal})
  function endSelection() {selecting = false; scheduleCapture()}
  document.addEventListener("pointerup", endSelection, {signal})
  document.addEventListener("pointercancel", endSelection, {signal})
  document.addEventListener("selectionchange", scheduleCapture, {signal})
  document.addEventListener("keydown", event => {
    if (menu.hidden || event.isComposing || event.keyCode === 229) return
    if (event.key === "Escape") dismiss()
    if (event.key === "Tab" && !event.shiftKey && editorShell.contains(document.activeElement)) {
      event.preventDefault()
      textarea.focus({preventScroll: true})
    }
  }, {signal})
  document.addEventListener("scroll", position, {capture: true, signal})
  window.addEventListener("resize", position, {signal})
  const observer = new MutationObserver(() => {
    if (snapshot && (!snapshot.isCurrent() || (!options.captureSelection && !menu.contains(document.activeElement)))) dismiss()
  })
  observer.observe(editorShell, {childList: true, subtree: true, characterData: true})
  return {position, dismiss, dismissAndFocus, destroy() {
    controller.abort()
    observer.disconnect()
    cancelAnimationFrame(frame)
    dismiss()
    menu.remove()
    highlights.remove()
  }}
}
