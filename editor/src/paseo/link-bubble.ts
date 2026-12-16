import {TextSelection} from "prosemirror-state"
import type {MarkdownSurface} from "../editor/surface.js"

interface LinkBubbleActions {
  /** A label for the Open button, or null when this href cannot be opened from the editor. */
  openLabel(href: string): string | null
  open(href: string): void
  edit(): void
}

const showDelay = 250
const hideDelay = 300

function linkAt(target: EventTarget | Node | null, root: HTMLElement): HTMLAnchorElement | null {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  const link = element?.closest<HTMLAnchorElement>("a[data-md-href]") ?? null
  return link && root.contains(link) ? link : null
}

/** Shows a link's destination with Open and Edit when the pointer rests on a link
 * or the caret is inside one. ⌘/Ctrl-click opens a link directly. */
export function mountLinkBubble(surface: MarkdownSurface, host: HTMLElement, actions: LinkBubbleActions) {
  const {view} = surface
  const bubble = document.createElement("div")
  bubble.className = "paseo-link-bubble"
  bubble.setAttribute("role", "toolbar")
  bubble.setAttribute("aria-label", "Link")
  bubble.hidden = true
  bubble.innerHTML = `<span class="paseo-link-href"></span><button type="button" data-action="open">Open</button><button type="button" data-action="edit">Edit</button>`
  host.append(bubble)
  const label = bubble.querySelector<HTMLElement>(".paseo-link-href")!
  const openButton = bubble.querySelector<HTMLButtonElement>('[data-action="open"]')!
  const editButton = bubble.querySelector<HTMLButtonElement>('[data-action="edit"]')!
  let anchor: HTMLAnchorElement | null = null
  let fromHover = false
  let showTimer: ReturnType<typeof setTimeout> | undefined
  let hideTimer: ReturnType<typeof setTimeout> | undefined

  function place() {
    if (!anchor?.isConnected) {hide(); return}
    const rect = anchor.getBoundingClientRect()
    const width = bubble.offsetWidth
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const below = rect.bottom + 6
    const top = below + bubble.offsetHeight > window.innerHeight - 8 ? rect.top - bubble.offsetHeight - 6 : below
    bubble.style.left = `${left}px`
    bubble.style.top = `${top}px`
  }
  function show(link: HTMLAnchorElement, hover: boolean) {
    clearTimeout(hideTimer)
    const href = link.getAttribute("data-md-href") ?? ""
    anchor = link
    fromHover = hover
    label.textContent = href
    label.title = href
    const open = actions.openLabel(href)
    openButton.hidden = !open
    openButton.textContent = open ?? "Open"
    editButton.disabled = !view.editable
    bubble.hidden = false
    place()
  }
  function hide() {
    clearTimeout(showTimer)
    clearTimeout(hideTimer)
    bubble.hidden = true
    anchor = null
  }
  function caretLink(): HTMLAnchorElement | null {
    const {selection} = view.state
    if (!selection.empty || !view.hasFocus()) return null
    const {node, offset} = view.domAtPos(selection.from)
    const inside = node.nodeType === Node.TEXT_NODE ? node : node.childNodes[Math.min(offset, node.childNodes.length - 1)] ?? node
    const before = node.nodeType !== Node.TEXT_NODE && offset > 0 ? node.childNodes[offset - 1] : null
    return linkAt(inside, view.dom) ?? (before ? linkAt(before, view.dom) : null)
  }
  /** Follow the caret after selection changes; a hover bubble stays until the pointer leaves. */
  function refresh() {
    const link = caretLink()
    if (link) show(link, false)
    else if (!fromHover) hide()
  }

  const over = (event: MouseEvent) => {
    const link = linkAt(event.target, view.dom)
    if (!link) return
    clearTimeout(hideTimer)
    if (link === anchor) return
    clearTimeout(showTimer)
    showTimer = setTimeout(() => show(link, true), showDelay)
  }
  const out = (event: MouseEvent) => {
    clearTimeout(showTimer)
    if (!linkAt(event.target, view.dom) || bubble.contains(event.relatedTarget as Node)) return
    if (linkAt(event.relatedTarget, view.dom) === anchor) return
    if (fromHover) hideTimer = setTimeout(() => {if (!caretLink()) hide(); else refresh()}, hideDelay)
  }
  const click = (event: MouseEvent) => {
    const link = linkAt(event.target, view.dom)
    if (!link || !(event.metaKey || event.ctrlKey)) return
    const href = link.getAttribute("data-md-href") ?? ""
    if (!actions.openLabel(href)) return
    event.preventDefault()
    event.stopPropagation()
    hide()
    actions.open(href)
  }
  view.dom.addEventListener("mouseover", over)
  view.dom.addEventListener("mouseout", out)
  view.dom.addEventListener("click", click, true)
  bubble.addEventListener("mouseenter", () => clearTimeout(hideTimer))
  bubble.addEventListener("mouseleave", event => {
    if (fromHover && linkAt(event.relatedTarget, view.dom) !== anchor) hideTimer = setTimeout(hide, hideDelay)
  })
  // Keep the editor selection when pressing a bubble button.
  bubble.addEventListener("mousedown", event => event.preventDefault())
  openButton.onclick = () => {
    const href = anchor?.getAttribute("data-md-href")
    hide()
    if (href) actions.open(href)
  }
  editButton.onclick = () => {
    const link = anchor
    hide()
    if (!link?.isConnected) return
    // Select the whole link so the editor's link dialog edits this one.
    const from = view.posAtDOM(link, 0)
    const to = view.posAtDOM(link, link.childNodes.length)
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)))
    view.focus()
    actions.edit()
  }
  const onKey = (event: KeyboardEvent) => {if (event.key === "Escape" && !bubble.hidden) hide()}
  const onScroll = () => {if (!bubble.hidden) place()}
  const onBlur = () => setTimeout(() => {
    if (!fromHover && !bubble.contains(document.activeElement)) hide()
  })
  document.addEventListener("keydown", onKey)
  window.addEventListener("scroll", onScroll, true)
  window.addEventListener("resize", onScroll)
  view.dom.addEventListener("blur", onBlur)

  return {
    refresh,
    hide,
    destroy() {
      hide()
      view.dom.removeEventListener("mouseover", over)
      view.dom.removeEventListener("mouseout", out)
      view.dom.removeEventListener("click", click, true)
      view.dom.removeEventListener("blur", onBlur)
      document.removeEventListener("keydown", onKey)
      window.removeEventListener("scroll", onScroll, true)
      window.removeEventListener("resize", onScroll)
      bubble.remove()
    },
  }
}
