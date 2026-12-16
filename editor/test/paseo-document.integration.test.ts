import assert from "node:assert/strict"
import test from "node:test"
import * as Y from "yjs"
import {PaseoDocument, type PaseoRpc} from "../src/paseo/document.js"
import {linkedWorkspaceFile, relativeFileHref} from "../src/paseo/tags.js"

test("two editors keep concurrent insertions, retry a lost deletion ack, and defer updates during composition", async () => {
  const daemon = new Y.Doc()
  daemon.getText("markdown").insert(0, "Original")
  let dropAcknowledgement = false
  const rpc: PaseoRpc = async <T>(method: string, args: Record<string, unknown>) => {
    assert.equal(method, "syncDocument")
    assert.equal(args.path, "notes.md")
    if (args.update) Y.applyUpdate(daemon, Buffer.from(String(args.update), "base64"))
    if (dropAcknowledgement) throw new Error("Disconnected")
    const vector = args.vector ? Buffer.from(String(args.vector), "base64") : undefined
    return {generation: "one", update: Buffer.from(Y.encodeStateAsUpdate(daemon, vector)).toString("base64")} as T
  }
  const left = await PaseoDocument.open(rpc, "notes.md")
  const right = await PaseoDocument.open(rpc, "notes.md")
  const sync = (client: PaseoDocument, receive = true) => client.sync(() => receive, () => {})
  left.edit("First Original")
  right.edit("Original last")
  await sync(left)
  await sync(right, false)
  assert.equal(right.source, "Original last")
  right.edit("Original last!")
  await sync(right)
  await sync(left)
  assert.equal(left.source, "First Original last!")
  assert.equal(left.source, right.source)
  left.edit("First last!")
  dropAcknowledgement = true
  await assert.rejects(sync(left), /Disconnected/)
  assert.equal(left.dirty, true)
  dropAcknowledgement = false
  await sync(left)
  await sync(right)
  assert.equal(right.source, "First last!")
  assert.equal(left.dirty, false)
  // Undo the left user's own edits, after remote patches and a lost acknowledgement.
  while (left.undo()) {}
  await sync(left)
  await sync(right)
  assert.equal(right.source, "Original last!")
  while (left.redo()) {}
  await sync(left)
  await sync(right)
  assert.equal(right.source, "First last!")
  left.destroy()
  right.destroy()
  daemon.destroy()
})

test("file tags store document-relative links with encoded names", () => {
  assert.equal(relativeFileHref("docs/index.md", "docs/Project #1.md"), "./Project%20%231.md")
  assert.equal(relativeFileHref("docs/a/notes.md", "assets/b.md"), "../../assets/b.md")
})

test("a replaced daemon room keeps unacknowledged edits and merges the daemon's changes", async () => {
  let daemon = new Y.Doc()
  daemon.getText("markdown").insert(0, "alpha\nbeta\ngamma\n")
  let generation = "one"
  const rpc: PaseoRpc = async <T>(_method: string, args: Record<string, unknown>) => {
    if (args.generation !== undefined && args.generation !== generation) {
      return {generation, update: Buffer.from(Y.encodeStateAsUpdate(daemon)).toString("base64")} as T
    }
    if (args.update) Y.applyUpdate(daemon, Buffer.from(String(args.update), "base64"))
    const vector = args.vector ? Buffer.from(String(args.vector), "base64") : undefined
    return {generation, update: Buffer.from(Y.encodeStateAsUpdate(daemon, vector)).toString("base64")} as T
  }
  const client = await PaseoDocument.open(rpc, "notes.md")
  const received: string[] = []
  const sync = () => client.sync(() => true, source => received.push(source))
  client.edit("alpha\nbeta, edited\ngamma\n")
  // The plugin reloads and another program edits the file before this editor syncs.
  daemon.destroy()
  daemon = new Y.Doc()
  daemon.getText("markdown").insert(0, "alpha\nbeta\ngamma, by an agent\n")
  generation = "two"
  await sync()
  assert.equal(client.source, "alpha\nbeta, edited\ngamma, by an agent\n")
  assert.deepEqual(received, [client.source])
  assert.equal(client.dirty, true)
  await sync()
  assert.equal(client.dirty, false)
  assert.equal(daemon.getText("markdown").toString(), "alpha\nbeta, edited\ngamma, by an agent\n")
  client.destroy()
})

test("workspace links resolve against the document folder", () => {
  assert.equal(linkedWorkspaceFile("docs/index.md", "./Project%20%231.md"), "docs/Project #1.md")
  assert.equal(linkedWorkspaceFile("docs/a/notes.md", "../../assets/b.md#top"), "assets/b.md")
  assert.equal(linkedWorkspaceFile("docs/index.md", "/README.md"), "README.md")
  assert.equal(linkedWorkspaceFile("index.md", "../outside.md"), null)
  assert.equal(linkedWorkspaceFile("index.md", "https://example.com/a.md"), null)
  assert.equal(linkedWorkspaceFile("index.md", "#heading"), null)
})
