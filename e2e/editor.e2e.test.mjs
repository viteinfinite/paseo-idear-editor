import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createDiscussions } from "../server/discussions.mjs"
import { createDocumentRooms } from "../server/document-rooms.mjs"
import { createWorkspace } from "../server/workspace.mjs"

const editorRequire = createRequire(new URL("../../../experiments/markdown-editor/package.json", import.meta.url))
const { chromium, expect } = editorRequire("@playwright/test")

const lightColors = {
  surface0: "rgb(247, 248, 249)", surface1: "rgb(235, 238, 241)", surface2: "rgb(224, 228, 232)",
  foreground: "rgb(29, 33, 39)", foregroundMuted: "rgb(71, 79, 88)", border: "rgb(196, 200, 206)",
  accent: "rgb(21, 92, 161)", accentForeground: "rgb(251, 253, 255)",
  statusSuccess: "rgb(25, 115, 68)", statusWarning: "rgb(126, 87, 12)", statusDanger: "rgb(158, 36, 45)",
}
const darkColors = {
  surface0: "rgb(16, 20, 29)", surface1: "rgb(30, 36, 45)", surface2: "rgb(43, 51, 61)",
  foreground: "rgb(232, 236, 240)", foregroundMuted: "rgb(179, 187, 195)", border: "rgb(88, 98, 109)",
  accent: "rgb(155, 210, 252)", accentForeground: "rgb(19, 28, 38)",
  statusSuccess: "rgb(115, 220, 160)", statusWarning: "rgb(244, 202, 105)", statusDanger: "rgb(251, 146, 152)",
}

test("two sandboxed panels share an edited Markdown file, discuss selected text with mentions and open a database", async t => {
  const root = await mkdtemp(join(tmpdir(), "paseo-editor-e2e-"))
  t.after(() => rm(root, {recursive: true, force: true}))
  const workspace = createWorkspace(root)
  const rooms = createDocumentRooms()
  await writeFile(join(root, "Brief.md"), "Shared")
  await writeFile(join(root, "Notes.md"), "Notes")
  await workspace.createDatabase({directoryPath: "Tasks"})
  await writeFile(join(root, "Tasks", "review.md"), "---\ntitle: Review brief\nstatus: Draft\n---\n\nReview")
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const {editorHtml} = await import("../client/build/editor-html.ts")

  const submissions = []
  const discussions = createDiscussions(join(root, ".test-discussions"))
  t.after(() => discussions.close())
  async function panel(firstWrite) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.exposeFunction("request", async (method, args) => {
      switch (method) {
        case "syncDocument":
          if (firstWrite && args.update) {
            await firstWrite
            firstWrite = undefined
          }
          return rooms.sync(root, args)
        case "listAgents": return [
          {id: "agent-123", name: "Release reviewer"},
          {id: "agent-234", name: "Release reviewer"},
        ]
        case "listColleagues": return discussions.listColleagues("workspace")
        case "registerColleague": return discussions.registerColleague("workspace", args)
        case "listDiscussions": return discussions.listDiscussions("workspace", args)
        case "submitSelection":
          submissions.push(args)
          await discussions.postDiscussion("workspace", workspace, args)
          if (submissions.length === 1) throw new Error("Paseo did not acknowledge the send.")
          return {status: "Posted to workspace and sent to agent."}
        case "index": return workspace.index()
        case "listDatabase": return workspace.listDatabase(args.directoryPath)
        case "updateRecord": return workspace.updateRecord(args)
        default: throw new Error("Unexpected RPC: " + method)
      }
    })
    await page.setContent('<iframe style="width:95vw;height:95vh" sandbox="allow-scripts"></iframe>')
    await page.evaluate(({html, colors}) => {
      const frame = document.querySelector("iframe")
      window.addEventListener("message", async ({source, data}) => {
        if (source !== frame.contentWindow) return
        if (data === "idear-ready") {
          source.postMessage({type: "appearance", colors, compact: false}, "*")
          source.postMessage({type: "open", path: "Brief.md"}, "*")
        } else if (data.type === "request") {
          try {source.postMessage({id: data.id, result: await window.request(data.method, data.args)}, "*")}
          catch (error) {source.postMessage({id: data.id, error: error.message}, "*")}
        }
      })
      frame.srcdoc = html
    }, {html: editorHtml, colors: lightColors})
    const frame = page.frameLocator("iframe")
    const editor = frame.locator(".ProseMirror")
    await expect(editor).toHaveText("Shared")
    function appearance(colors, compact) {
      return page.evaluate(message => document.querySelector("iframe").contentWindow.postMessage(message, "*"),
        {type: "appearance", colors, compact})
    }
    return {page, frame, editor, appearance}
  }

  const firstWrite = Promise.withResolvers()
  t.after(() => firstWrite.resolve())
  const [a, b] = await Promise.all([panel(firstWrite.promise), panel()])
  const toolbar = a.frame.getByRole("toolbar", {name: "Text formatting"})
  await expect(toolbar).toBeVisible()
  await expect(a.frame.locator(".paseo-editor")).toHaveCSS("background-color", lightColors.surface0)
  await expect(a.editor).toHaveCSS("color", lightColors.foreground)
  await a.editor.press("Home")
  for (const _ of "Shared") await a.editor.press("Shift+ArrowRight")
  await toolbar.getByRole("button", {name: "Bold", exact: true}).click()
  await a.appearance(darkColors, false)
  await expect(a.editor).toHaveCSS("color", darkColors.foreground)
  await expect(a.editor.locator("strong")).toHaveText("Shared")
  assert.equal(await readFile(join(root, "Brief.md"), "utf8"), "Shared")
  firstWrite.resolve()
  await expect(b.editor.locator("strong")).toHaveText("Shared")
  await expect.poll(() => readFile(join(root, "Brief.md"), "utf8")).toContain("**Shared**")
  await toolbar.getByRole("button", {name: "Undo", exact: true}).click()
  await expect(b.editor.locator("strong")).toHaveCount(0)
  await toolbar.getByRole("button", {name: "Redo", exact: true}).click()
  await expect(b.editor.locator("strong")).toHaveText("Shared")
  await toolbar.getByRole("button", {name: "Undo", exact: true}).click()
  await expect(b.editor.locator("strong")).toHaveCount(0)
  await expect(a.editor).toHaveText("Shared")
  await a.editor.locator("p").click()
  await a.editor.press("End")
  await a.editor.pressSequentially(" @literal")
  await expect(a.frame.getByRole("listbox", {name: "Mention suggestions"})).toBeHidden()
  await expect(b.editor).toHaveText("Shared @literal")
  const saved = await readFile(join(root, "Brief.md"), "utf8")

  await b.frame.getByRole("button", {name: "Discussions", exact: true}).click()
  await b.frame.getByLabel("Your mention name").fill("Morgan")
  await b.frame.getByRole("button", {name: "Join mentions"}).click()
  await expect(b.frame.getByText(/@Morgan is available/)).toBeVisible()

  await a.editor.locator("p").dblclick({position: {x: 8, y: 8}})
  const dialog = a.frame.getByRole("dialog", {name: "Discuss selected text"})
  const message = dialog.getByRole("textbox", {name: "Message about selected text"})
  await expect(message).toBeVisible()
  // With two agents there is no implicit private destination. Enter must
  // never turn an unaddressed draft into a public workspace post.
  await message.fill("Unaddressed question")
  // Host appearance can change while a discussion draft holds the selection.
  await a.page.setViewportSize({width: 390, height: 844})
  await a.appearance(darkColors, true)
  const narrow = a.frame.locator("html[data-paseo-compact][data-paseo-dark]")
  await expect(narrow).toHaveCount(1)
  await expect(a.frame.locator(".paseo-editor")).toHaveCSS("background-color", darkColors.surface0)
  await expect(a.editor).toHaveCSS("color", darkColors.foreground)
  await expect(message).toHaveValue("Unaddressed question")
  await expect(message).toBeFocused()
  await expect(dialog).toHaveCSS("background-color", darkColors.surface1)
  assert.ok(await narrow.evaluate(root => root.scrollWidth <= root.clientWidth + 1))
  // Formatting, sync state, discussions and the overflow menu share one header row.
  const more = a.frame.getByRole("button", {name: "More actions"})
  const [toolbarBox, moreBox] = [await toolbar.boundingBox(), await more.boundingBox()]
  assert.ok(Math.abs(toolbarBox.y + toolbarBox.height / 2 - (moreBox.y + moreBox.height / 2)) < 2)
  assert.ok(moreBox.x + moreBox.width <= 390)
  assert.ok(await dialog.evaluate(element => {
    const bounds = element.getBoundingClientRect()
    return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight
  }))
  const audience = dialog.locator(".audience")
  await expect(audience).toHaveText(/Visible to everyone in this workspace/)
  await message.press("Enter")
  await expect(message).toBeVisible()
  await expect(dialog.getByText("Mention someone with @, or click Post to workspace.")).toBeVisible()
  assert.equal(submissions.length, 0)
  await message.pressSequentially(" @Rele")
  await message.press("Enter")
  await expect(message).toHaveValue("Unaddressed question @Release reviewer ")
  await expect(dialog.getByRole("button", {name: "Send to @Release reviewer · agent-123", exact: true})).toBeVisible()
  await expect(audience).toHaveText(/Only @Release reviewer · agent-123 receives this; it isn't posted/)
  // Workspace files are not taggable; only colleagues and agent sessions are.
  await message.fill("Please review @Not")
  await expect(dialog.getByText("No matching mentions")).toBeVisible()
  await message.fill("Please review")
  await message.pressSequentially(" @Mor")
  await dialog.getByRole("option", {name: /Morgan/}).click()
  await expect(audience).toHaveText(/Posted to workspace discussions; @Morgan mentioned/)
  await expect(dialog.getByRole("button", {name: "Post to workspace", exact: true})).toBeVisible()
  await message.pressSequentially(" @Rele")
  await expect(dialog.getByRole("group", {name: "Agents"}).getByRole("option")).toHaveCount(2)
  await message.press("ArrowDown")
  await message.press("Enter")
  assert.equal(submissions.length, 0)
  const send = dialog.getByRole("button", {name: "Post and send to @Release reviewer · agent-234", exact: true})
  await expect(audience).toHaveText(/Posted to the workspace and sent to @Release reviewer · agent-234/)
  await send.click()
  await expect(dialog.getByText("Paseo did not acknowledge the send.")).toBeVisible()
  await expect(message).toHaveValue(/Please review/)
  await send.click()
  await expect(dialog).toBeHidden()
  assert.deepEqual(submissions[1], submissions[0])
  const [submitted] = submissions
  assert.equal(submitted.quote, "Shared")
  assert.equal(submitted.path, "Brief.md")
  assert.deepEqual(submitted.agents, ["agent-234"])
  assert.deepEqual(submitted.colleagues, discussions.listColleagues("workspace").map(person => person.id))
  assert.match(submitted.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.deepEqual(submitted.files, [])
  await expect(b.frame.locator(".discussion-list blockquote")).toHaveText("Shared")
  assert.equal(await readFile(join(root, "Brief.md"), "utf8"), saved)
  await expect(b.editor).toHaveText("Shared @literal")
  await a.editor.locator("p").dblclick({position: {x: 88, y: 8}})
  await expect(message).toBeVisible()
  await message.fill("Draft against the old passage")
  await b.editor.press("End")
  await b.editor.pressSequentially(" revised")
  await expect(dialog).toBeHidden()
  assert.equal(submissions.length, 2)
  await more.click()
  await expect(a.frame.getByLabel("Open document or database")).toBeFocused()
  await a.frame.getByLabel("Open document or database").selectOption("db:Tasks")
  await expect(a.frame.getByRole("dialog", {name: "More actions"})).toBeHidden()
  await expect(toolbar).toBeHidden()
  const title = a.frame.getByRole("gridcell", {name: /Document for Review brief/})
  await title.dblclick()
  const input = a.frame.getByLabel("Edit Document for Review brief")
  await expect(input).toHaveCSS("color", darkColors.foreground)
  assert.ok(await narrow.evaluate(root => root.scrollWidth <= root.clientWidth + 1))
  await input.fill("Reviewed together")
  await input.press("Enter")
  await expect.poll(() => readFile(join(root, "Tasks/review.md"), "utf8")).toContain("Reviewed together")
  await a.appearance(lightColors, false)
  await expect(a.frame.locator("html:is([data-paseo-compact], [data-paseo-dark])")).toHaveCount(0)
  await expect(a.frame.getByRole("gridcell", {name: /Document for Reviewed together/})).toBeVisible()
})
