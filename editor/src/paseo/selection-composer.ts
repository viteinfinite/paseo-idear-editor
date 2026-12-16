import type {MarkdownSurface} from "../editor/surface.js"
import {mountSelectionPopover} from "../selection-context/popover.js"
import type {SelectionSnapshot} from "../selection-context/types.js"
import type {PaseoRpc} from "./document.js"

// Only agent sessions and colleagues who joined workspace mentions can be tagged.
type Kind = "colleagues" | "agents"
type Candidate = {id: string; name: string}
type Mention = Candidate & {kind: Kind; start: number; end: number}

function requestUuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
}

export function mountPaseoSelectionComposer(surface: MarkdownSurface, path: string, rpc: PaseoRpc,
  prepare: () => Promise<() => void>, delivered: (message: string) => void, available: () => boolean,
  discussable: (from: number, to: number) => boolean = () => true) {
  const menu = document.createElement("section")
  menu.className = "selection-context paseo-selection"
  menu.setAttribute("role", "dialog")
  menu.setAttribute("aria-label", "Discuss selected text")
  menu.innerHTML = `<header><span class="selection-context-icon" aria-hidden="true">↳</span><strong>Discuss selected text</strong>
    <button type="button" data-action="close" aria-label="Dismiss selection menu">×</button></header>
    <div class="selection-context-compose"><textarea rows="1" maxlength="4000" aria-label="Message about selected text"
      placeholder="Message, or @ to mention an agent or person…"></textarea></div>
    <div class="selection-context-suggestions" role="listbox" aria-label="Mention suggestions" hidden></div>
    <p class="selection-context-status audience" id="paseo-selection-audience" aria-live="polite"><span aria-hidden="true"></span> <span></span></p>
    <footer><button type="button" data-action="mention" aria-label="Choose a mention">@</button>
    <button type="button" data-action="send" aria-describedby="paseo-selection-audience"></button></footer><p class="selection-context-status" role="status" hidden></p>`
  const textarea = menu.querySelector("textarea")!
  const suggestions = menu.querySelector<HTMLElement>('[role="listbox"]')!
  const audienceIcon = menu.querySelector<HTMLElement>(".audience > span:first-child")!
  const audienceText = menu.querySelector<HTMLElement>(".audience > span:last-child")!
  const send = menu.querySelector<HTMLButtonElement>('[data-action="send"]')!
  const status = menu.querySelector<HTMLElement>('[role="status"]')!
  let loadingAgents = false
  let snapshot: SelectionSnapshot | null = null
  let mentions: Mention[] = []
  let previousText = ""
  let beforeEdit: {start: number; end: number} | null = null
  let agents: Candidate[] = [], colleagues: Candidate[] = []
  let options: Array<Candidate & {kind: Kind}> = []
  let active = 0
  let requestId = ""
  let sending = false
  let pendingDirectories = 0
  let loadErrors: string[] = []
  let error = ""

  const popover = mountSelectionPopover({editorShell: surface.view.dom, menu, textarea,
    viewport: surface.view.dom.closest<HTMLElement>(".paseo-content") ?? undefined,
    captureSelection(range) {
      if (!available() || surface.view.composing) return null
      const {view, revision} = surface
      const from = view.posAtDOM(range.startContainer, range.startOffset)
      const to = view.posAtDOM(range.endContainer, range.endOffset)
      if (from >= to || !discussable(from, to)) return null
      const text = view.state.doc.textBetween(from, to, "\n")
      const doc = {identity: path, relativePath: path, ...surface.selectionSourceContext(from, to)}
      return {text, from, to, range: range.cloneRange(), document: doc,
        isCurrent: () => available() && surface.revision === revision && !surface.view.composing}
    },
    onOpen(captured) {
      snapshot = captured
      mentions = []
      previousText = ""
      agents = []
      colleagues = []
      loadErrors = []
      loadingAgents = true
      pendingDirectories = 2
      error = ""
      sending = false
      active = 0
      requestId = ""
      for (const kind of ["agents", "colleagues"] as const) {
        void rpc<Candidate[]>(kind === "agents" ? "listAgents" : "listColleagues", {}).then(result => {
          if (snapshot !== captured) return
          if (kind === "agents") agents = result
          else colleagues = result
        }).catch(() => {
          if (snapshot === captured) loadErrors.push(`Could not load workspace ${kind}.`)
        }).finally(() => {
          if (snapshot === captured) {
            if (kind === "agents") loadingAgents = false
            pendingDirectories--
            render()
          }
        })
      }
      render()
    },
    onDismiss() {snapshot = null; beforeEdit = null},
  })

  function query() {
    const end = textarea.selectionStart
    if (end !== textarea.selectionEnd || mentions.some(m => end > m.start && end <= m.end)) return null
    const match = /(?:^|\s)@([^\s@]*)$/u.exec(textarea.value.slice(0, end))
    return match ? {start: end - match[1]!.length - 1, end, filter: match[1]!.toLowerCase()} : null
  }
  // Only the first mentioned agent receives the message; the picker hides further agents.
  function recipient() {
    return mentions.find(m => m.kind === "agents")
  }
  // Same-named candidates are told apart by id, as in the @ picker.
  function candidateLabel(candidate: Candidate, people: Candidate[]) {
    const duplicate = people.some(p => p.name === candidate.name && p.id !== candidate.id)
    return duplicate ? `${candidate.name} · ${candidate.id}` : candidate.name
  }
  /** Sets the audience line and the send button label from the current recipients. */
  function renderDelivery() {
    const mentioned = recipient()
    const agent = mentioned && {name: candidateLabel(mentioned, agents)}
    const shared = [...new Map(mentions.filter(m => m.kind === "colleagues").map(m => [m.id, m.name])).values()]
    if (agent && shared.length) {
      audienceIcon.textContent = "🌐"
      audienceText.textContent = `Posted to the workspace and sent to @${agent.name}`
      send.textContent = `Post and send to @${agent.name}`
    } else if (agent) {
      audienceIcon.textContent = "🔒"
      audienceText.textContent = `Only @${agent.name} receives this; it isn't posted`
      send.textContent = `Send to @${agent.name}`
    } else if (shared.length) {
      audienceIcon.textContent = "🌐"
      audienceText.textContent = `Posted to workspace discussions; ${shared.map(name => "@" + name).join(", ")} mentioned`
      send.textContent = "Post to workspace"
    } else {
      audienceIcon.textContent = "🌐"
      audienceText.textContent = "Visible to everyone in this workspace"
      send.textContent = "Post to workspace"
    }
  }
  function render() {
    if (!snapshot) return
    const current = query()
    suggestions.replaceChildren()
    suggestions.hidden = !current
    options = []
    const agent = mentions.find(m => m.kind === "agents")
    if (current) {
      for (const kind of ["colleagues", "agents"] as const) {
        const people = kind === "agents" ? agents : colleagues
        const filtered = people.filter(item => (!agent || kind !== "agents" || item.id === agent.id) &&
          (item.name.toLowerCase().includes(current.filter) || item.id.toLowerCase().includes(current.filter))).slice(0, 12)
        if (!filtered.length) continue
        const group = document.createElement("div")
        group.setAttribute("role", "group")
        const heading = document.createElement("strong")
        heading.textContent = kind[0]!.toUpperCase() + kind.slice(1)
        group.setAttribute("aria-label", heading.textContent)
        group.append(heading)
        for (const candidate of filtered) {
          const index = options.length
          options.push({...candidate, kind})
          const option = document.createElement("button")
          option.type = "button"
          option.setAttribute("role", "option")
          option.textContent = candidateLabel(candidate, people)
          option.onmousedown = e => e.preventDefault()
          option.onclick = () => choose(index)
          group.append(option)
        }
        suggestions.append(group)
      }
      active = Math.min(active, Math.max(0, options.length - 1))
      suggestions.querySelectorAll('[role="option"]').forEach((item, index) => item.setAttribute("aria-selected", String(index === active)))
      if (!options.length) suggestions.textContent = pendingDirectories ? "Loading mentions…" : "No matching mentions"
    }
    textarea.setAttribute("aria-expanded", String(!suggestions.hidden))
    textarea.readOnly = sending
    renderDelivery()
    send.disabled = sending || loadingAgents || !textarea.value.trim()
    status.textContent = error || loadErrors.join(" ")
    status.hidden = !status.textContent
    textarea.style.height = "auto"
    textarea.style.height = Math.min(144, textarea.scrollHeight) + "px"
    popover.position()
  }
  // Track only mentions explicitly accepted from the picker. Removing or editing
  // a mention must remove its recipient ID even when two people have the same name.
  function recordEdit(start: number, end: number, length: number) {
    const shift = length - (end - start)
    mentions = mentions.flatMap(m => {
      if (m.end <= start) return [m]
      if (m.start >= end) return [{...m, start: m.start + shift, end: m.end + shift}]
      return []
    }).filter(m => {
      const value = textarea.value
      return value.slice(m.start, m.end) === "@" + m.name &&
        (m.start === 0 || /\s/u.test(value[m.start - 1]!)) &&
        !/^[\p{L}\p{N}_/\-]/u.test(value.slice(m.end))
    })
    previousText = textarea.value
    requestId = ""
    error = ""
    active = 0
  }
  textarea.onbeforeinput = () => {beforeEdit = {start: textarea.selectionStart, end: textarea.selectionEnd}}
  textarea.oninput = () => {
    const value = textarea.value
    let start = 0, tail = 0
    // Restrict prefix/suffix matches to the actual caret for repeated labels.
    const maxStart = Math.min(beforeEdit?.start ?? previousText.length, textarea.selectionStart)
    while (start < maxStart && start < previousText.length && previousText[start] === value[start]) start++
    const maxTail = Math.min(previousText.length - (beforeEdit?.end ?? start), value.length - textarea.selectionEnd)
    while (tail < maxTail && tail < previousText.length - start && tail < value.length - start &&
      previousText[previousText.length - 1 - tail] === value[value.length - 1 - tail]) tail++
    recordEdit(start, previousText.length - tail, value.length - start - tail)
    beforeEdit = null
    render()
  }
  function choose(index: number) {
    const current = query(), option = options[index]
    if (!current || !option) return
    insertMention(option, current.start, current.end)
  }
  // Replaces start..end with a tracked mention, as the picker does.
  function insertMention(option: Candidate & {kind: Kind}, start: number, end: number) {
    if (sending) return
    const prefix = start && !/\s/u.test(textarea.value[start - 1]!) ? " " : ""
    const label = "@" + option.name
    const inserted = prefix + label + " "
    if (textarea.value.length - (end - start) + inserted.length > textarea.maxLength) return
    textarea.setRangeText(inserted, start, end, "end")
    recordEdit(start, end, inserted.length)
    const mentionStart = start + prefix.length
    mentions.push({id: option.id, name: option.name, kind: option.kind, start: mentionStart, end: mentionStart + label.length})
    textarea.focus({preventScroll: true})
    render()
  }
  async function submit(fromButton = false) {
    const captured = snapshot
    if (!captured || send.disabled || !textarea.value.trim()) return
    if (!captured.isCurrent()) {popover.dismiss(); return}
    if (!fromButton && !mentions.length) {
      error = "Mention someone with @, or click Post to workspace."
      render()
      return
    }
    const loc = captured.document?.sourceLocation
    const location = loc?.start && loc.end ? `${loc.precision} ${loc.start.line}:${loc.start.column}–${loc.end.line}:${loc.end.column}` : "unavailable"
    const ids = (kind: Kind) => [...new Set(mentions.filter(m => m.kind === kind).map(m => m.id))]
    requestId ||= requestUuid()
    const agent = recipient()
    sending = true
    error = ""
    render()
    let release: (() => void) | undefined
    try {
      release = await prepare()
      if (captured !== snapshot || !captured.isCurrent()) return
      const result = await rpc<{status: string}>("submitSelection", {requestId, path, location, quote: captured.text,
        message: textarea.value.trim(), agents: agent ? [agent.id] : [], colleagues: ids("colleagues"), files: []})
      if (captured !== snapshot) return
      if (agent) popover.dismiss()
      else popover.dismissAndFocus()
      delivered(result.status)
    } catch (cause) {
      if (captured === snapshot) error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      release?.()
      if (captured === snapshot) {sending = false; render()}
    }
  }
  menu.querySelector<HTMLButtonElement>('[data-action="close"]')!.onclick = popover.dismissAndFocus
  menu.querySelector<HTMLButtonElement>('[data-action="mention"]')!.onclick = () => {
    if (sending) return
    const start = textarea.selectionStart, end = textarea.selectionEnd
    const text = start && !/\s/u.test(textarea.value[start - 1]!) ? " @" : "@"
    textarea.setRangeText(text, start, end, "end")
    recordEdit(start, end, text.length)
    textarea.focus({preventScroll: true})
    render()
  }
  send.onclick = () => {void submit(true)}
  textarea.onclick = render
  textarea.onkeyup = render
  menu.onkeydown = event => {
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === "Escape") {event.preventDefault(); popover.dismissAndFocus(); return}
    if (event.target !== textarea || sending) return
    if (options.length && !event.shiftKey && (event.key === "Tab" || event.key === "Enter")) {
      event.preventDefault(); choose(active); return
    }
    if (options.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault()
      active = (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length
      render()
      suggestions.querySelector('[aria-selected="true"]')?.scrollIntoView({block: "nearest"})
      return
    }
    if (event.key === "Enter" && !event.shiftKey) {event.preventDefault(); if (!query()) void submit()}
  }
  return {refresh: render, destroy: popover.destroy}
}
