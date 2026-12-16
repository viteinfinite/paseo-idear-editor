import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { chromium, expect } from "@playwright/test"
import { createDocumentRooms } from "../server/document-rooms.mjs"
import { createWorkspace } from "../server/workspace.mjs"

const filler = Array.from({length: 60}, (_, i) => `Line ${i}`).join("\n\n")
const source = `Alpha **alpha** start.\n\n${filler}\n\nLast alpha here.\n`

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "paseo-find-e2e-"))
  t.after(() => rm(root, {recursive: true, force: true}))
  await writeFile(join(root, "Brief.md"), source)
  const workspace = createWorkspace(root)
  const rooms = createDocumentRooms()
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const {editorHtml} = await import("../client/build/editor-html.ts")
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  await page.exposeFunction("request", (method, args) => {
    if (method === "syncDocument") return rooms.sync(root, args)
    if (method === "index") return workspace.index()
    if (method.startsWith("list")) return []
    throw new Error("Unexpected RPC: " + method)
  })
  await page.setContent('<iframe sandbox="allow-scripts" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>')
  await page.evaluate(html => {
    const frame = document.querySelector("iframe")
    window.addEventListener("message", async ({source, data}) => {
      if (source !== frame.contentWindow) return
      if (data === "idear-ready") source.postMessage({type: "open", path: "Brief.md"}, "*")
      else if (data.type === "request") {
        try {source.postMessage({id: data.id, result: await window.request(data.method, data.args)}, "*")}
        catch (error) {source.postMessage({id: data.id, error: error.message}, "*")}
      }
    })
    frame.srcdoc = html
  }, editorHtml)
  const frame = page.frameLocator("iframe")
  const editor = frame.locator(".ProseMirror")
  await expect(editor).toContainText("Last alpha here.")
  await editor.focus()
  const bar = frame.getByRole("search", {name: "Find and replace in document"})
  return {page, frame, editor, bar, root, errors,
    find: bar.getByRole("searchbox", {name: "Find"}), replacement: bar.getByRole("textbox", {name: "Replace with"}),
    status: bar.locator("output"), discuss: frame.getByRole("dialog", {name: "Discuss selected text"}),
    saved: () => readFile(join(root, "Brief.md"), "utf8")}
}

for (const modifier of ["Meta", "Control"]) test(`${modifier}+F finds, scrolls to matches and closes with Escape`, async t => {
  const {page, editor, bar, find, replacement, status, discuss, errors, saved} = await setup(t)
  await page.keyboard.press(`${modifier}+f`)
  await expect(find).toBeFocused()
  await expect(replacement).toBeHidden()
  await page.keyboard.type("alpha")
  await expect(status).toHaveText("1 of 3")
  await find.press("Enter")
  await expect(status).toHaveText("2 of 3")
  await page.keyboard.press(`${modifier}+g`)
  await expect(status).toHaveText("3 of 3")
  await expect(find).toBeFocused()
  await expect(editor.locator(".ProseMirror-active-search-match")).toBeInViewport()
  await find.press("Enter")
  await expect(status).toHaveText("1 of 3")
  await find.press("Shift+Enter")
  await expect(status).toHaveText("3 of 3")
  await bar.getByLabel("Match case").check()
  await expect(status).toHaveText(/of 2$/)
  await bar.getByLabel("Regex").check()
  await find.fill("[")
  await expect(status).toHaveText("Invalid regular expression")
  await find.fill("nothing here")
  await expect(status).toHaveText("No results")
  await find.fill("alpha")
  await page.keyboard.press("Escape")
  await expect(bar).toBeHidden()
  await expect(editor).toBeFocused()
  await expect(editor.locator(".ProseMirror-search-match, .ProseMirror-active-search-match")).toHaveCount(0)
  // The match stays selected, but the user did not pick it for discussion.
  await page.waitForTimeout(200)
  await expect(discuss).toBeHidden()
  assert.equal(await saved(), source)
  assert.deepEqual(errors, [])
})

test("⌥⌘F replaces matches, each as one undo step", async t => {
  const {page, frame, editor, bar, find, replacement, status, errors, saved} = await setup(t)
  // macOS reports ⌥F as "ƒ".
  const handled = await editor.evaluate(element => !element.dispatchEvent(new KeyboardEvent("keydown",
    {key: "ƒ", code: "KeyF", metaKey: true, altKey: true, bubbles: true, cancelable: true})))
  assert.ok(handled)
  await expect(replacement).toBeVisible()
  await expect(find).toBeFocused()
  await find.fill("alpha")
  await replacement.fill("gamma")
  await expect(status).toHaveText("1 of 3")
  await bar.getByRole("button", {name: "Replace", exact: true}).click()
  await expect(status).toHaveText("1 of 2")
  await expect(editor.locator("p").first()).toHaveText("gamma alpha start.")
  await bar.getByRole("button", {name: "Replace all"}).click()
  await expect(status).toHaveText("No results")
  await expect.poll(saved).toBe(source.replace(/alpha/gi, "gamma"))
  const undo = frame.getByRole("button", {name: "Undo", exact: true})
  await undo.click()
  await expect(editor.locator("p").first()).toHaveText("gamma alpha start.")
  await expect(status).toHaveText(/of 2$/)
  await undo.click()
  await expect.poll(saved).toBe(source)
  await page.keyboard.press("Control+f")
  await expect(replacement).toBeHidden()
  await page.keyboard.press("Control+Alt+f")
  await expect(replacement).toBeFocused()
  assert.deepEqual(errors, [])
})

test("find starts from the selection, follows outside edits and fits a narrow panel", async t => {
  const {page, frame, editor, bar, find, status, discuss, root, errors} = await setup(t)
  await page.setViewportSize({width: 320, height: 640})
  await editor.locator("p").first().dblclick({position: {x: 8, y: 8}})
  await expect(discuss).toBeVisible()
  await page.keyboard.press("Control+Alt+f")
  await expect(discuss).toBeHidden()
  await expect(find).toHaveValue("Alpha")
  await expect(status).toHaveText("1 of 3")
  assert.ok(await bar.evaluate(element => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= innerWidth))
  await writeFile(join(root, "Brief.md"), source + "\nOne more alpha.\n")
  await expect(status).toHaveText(/of 4$/)
  await page.keyboard.press("Escape")
  await frame.getByRole("button", {name: "More actions"}).click()
  await frame.getByRole("button", {name: "Find and replace"}).click()
  await expect(bar).toBeVisible()
  await expect(bar.locator("input:focus")).toHaveCount(1)
  // A passage the user selects still opens the discussion box.
  await page.keyboard.press("Escape")
  await editor.locator("p").nth(1).dblclick({position: {x: 8, y: 8}})
  await expect(discuss).toBeVisible()
  assert.deepEqual(errors, [])
})
