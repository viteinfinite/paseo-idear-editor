import type {PaseoRpc} from "./document.js"
import {mountToolbarIcons} from "../toolbar-icons.js"
import "./discussions.css"

interface Colleague {id: string; name: string}
interface Discussion {
  id: string
  date: string
  path: string
  location: string
  quote: string
  message: string
  files: string[]
  colleagues: Colleague[]
}

function discussionEntry(item: Discussion): HTMLElement {
  const entry = document.createElement("article")
  const context = document.createElement("strong")
  context.textContent = [item.path, item.location].filter(Boolean).join(" · ")
  const quote = document.createElement("blockquote")
  quote.textContent = item.quote
  const message = document.createElement("p")
  message.textContent = item.message
  const details = document.createElement("small")
  const time = new Date(item.date)
  details.textContent = [
    ...item.colleagues.map(person => "@" + person.name),
    ...item.files,
    ...(Number.isNaN(time.getTime()) ? [] : [time.toLocaleString()]),
  ].join(" · ")
  entry.append(context, quote, message, details)
  return entry
}

export function mountDiscussions(host: HTMLElement, rpc: PaseoRpc) {
  const header = host.querySelector("header")!
  const toggle = document.createElement("button")
  toggle.type = "button"
  toggle.className = "paseo-icon-button paseo-discussions-toggle"
  toggle.title = "Discussions"
  toggle.setAttribute("aria-label", "Discussions")
  toggle.setAttribute("aria-expanded", "false")
  toggle.innerHTML = `<span data-toolbar-icon="discussion"></span><span class="paseo-badge" aria-hidden="true" hidden></span>`
  mountToolbarIcons(toggle)
  const badge = toggle.querySelector<HTMLElement>(".paseo-badge")!
  header.querySelector(".paseo-menu-button")!.before(toggle)
  const panel = document.createElement("section")
  panel.hidden = true
  panel.className = "paseo-discussions"
  panel.setAttribute("aria-label", "Workspace discussions")
  panel.innerHTML = `<h2>Workspace discussions</h2>
    <p>Everyone in this workspace can read these messages and their selected passages.</p>
    <div class="join-discussions"><label>Your mention name <input required maxlength="80" autocomplete="off"></label>
    <button type="button">Join mentions</button></div>
    <output role="status"></output><div class="discussion-list"></div><button class="older" hidden>Older discussions</button> <button class="latest" hidden>Latest discussions</button>`
  header.after(panel)
  const older = panel.querySelector<HTMLButtonElement>(".older")!
  const latest = panel.querySelector<HTMLButtonElement>(".latest")!
  const input = panel.querySelector("input")!
  const join = panel.querySelector<HTMLButtonElement>(".join-discussions button")!
  const status = panel.querySelector("output")!
  const list = panel.querySelector<HTMLElement>(".discussion-list")!
  let generation = 0
  let timer: ReturnType<typeof setTimeout>
  let lastIds = ""
  let before: string | undefined
  let lastId: string | undefined

  async function refresh(current: number) {
    try {
      const items = await rpc<Discussion[]>("listDiscussions", before ? {before} : {})
      if (current !== generation) return
      lastId = items.at(-1)?.id
      older.hidden = items.length < 40
      // The badge reuses the latest first page; it only appears once the panel has loaded it.
      if (!before) showCount(items.length, !older.hidden)
      latest.hidden = !before
      const ids = JSON.stringify(items.map(item => item.id))
      if (ids !== lastIds) {
        list.replaceChildren(...items.map(discussionEntry))
        if (!items.length) list.textContent = "No discussions yet."
        lastIds = ids
      }
    } catch (error) {
      if (current === generation) {
        list.textContent = error instanceof Error ? error.message : "Could not load discussions."
        lastIds = ""
      }
    } finally {
      if (current === generation && !before) timer = setTimeout(() => void refresh(current), 3000)
    }
  }

  function showCount(count: number, hasMore: boolean) {
    const label = hasMore ? `${count}+` : String(count)
    badge.hidden = !count
    badge.textContent = label
    toggle.title = count ? `Discussions (${label})` : "Discussions"
  }

  function loadPage(cursor?: string) {
    before = cursor
    clearTimeout(timer)
    void refresh(++generation)
  }
  // While the panel is closed, a slower poll keeps the badge current.
  let countTimer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  async function pollCount() {
    if (panel.hidden) {
      try {
        const items = await rpc<Discussion[]>("listDiscussions", {})
        if (panel.hidden) showCount(items.length, items.length >= 40)
      } catch {
        // The badge keeps its last count; opening the panel shows the error.
      }
    }
    if (!stopped) countTimer = setTimeout(() => void pollCount(), 15_000)
  }
  void pollCount()
  older.onclick = () => {if (lastId) loadPage(lastId)}
  latest.onclick = () => loadPage()
  toggle.onclick = () => {
    panel.hidden = !panel.hidden
    toggle.setAttribute("aria-expanded", String(!panel.hidden))
    clearTimeout(timer)
    generation++
    if (!panel.hidden) loadPage()
  }
  input.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {event.preventDefault(); join.click()}
  }
  join.onclick = async () => {
    const name = input.value.trim()
    if (!name || join.disabled) return
    join.disabled = true
    try {
      const person = await rpc<Colleague>("registerColleague", {name})
      status.textContent = `@${person.name} is available in this workspace’s mention picker.`
      input.value = ""
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Could not register your name."
    } finally {join.disabled = false}
  }
  return {destroy() {
    generation++
    clearTimeout(timer)
    stopped = true
    clearTimeout(countTimer)
    panel.remove()
    toggle.remove()
  }}
}
