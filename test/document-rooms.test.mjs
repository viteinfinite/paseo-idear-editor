import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as Y from "yjs"
import { createDocumentRooms } from "../server/document-rooms.mjs"

const encode = bytes => Buffer.from(bytes).toString("base64")

test("two editors merge concurrent edits and retry safely", async t => {
  const root = await mkdtemp(join(tmpdir(), "idear-paseo-rooms-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = "Notes.md"
  const file = join(root, path)
  await writeFile(file, "shared")
  const rooms = createDocumentRooms()
  const open = await rooms.sync(root, { path })
  const peers = [new Y.Doc(), new Y.Doc()]
  for (const peer of peers) Y.applyUpdate(peer, Buffer.from(open.update, "base64"))
  peers[0].getText("markdown").insert(0, "A ")
  peers[1].getText("markdown").insert(6, " B")

  const requests = peers.map(peer => ({
    path, generation: open.generation, vector: encode(Y.encodeStateVector(peer)),
    update: encode(Y.encodeStateAsUpdate(peer, Buffer.from(open.vector, "base64"))),
  }))
  await Promise.all(requests.map(request => rooms.sync(root, request)))
  for (const [index, request] of requests.entries()) {
    const response = await rooms.sync(root, request)
    Y.applyUpdate(peers[index], Buffer.from(response.update, "base64"))
    assert.equal(peers[index].getText("markdown").toString(), "A shared B")
  }
  assert.equal(await readFile(file, "utf8"), "A shared B")
})

test("an external write merges into the open room and keeps concurrent typing", async t => {
  const root = await mkdtemp(join(tmpdir(), "idear-paseo-rooms-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = "Notes.md"
  const file = join(root, path)
  await writeFile(file, "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n")
  const rooms = createDocumentRooms()
  const open = await rooms.sync(root, { path })
  const peer = new Y.Doc()
  Y.applyUpdate(peer, Buffer.from(open.update, "base64"))
  const before = Y.encodeStateVector(peer)
  const text = peer.getText("markdown")
  text.insert(text.toString().indexOf("First") + 5, " edited")

  // An agent rewrites another paragraph while the editor has unsent typing.
  await writeFile(file, "# Title\n\nFirst paragraph.\n\nSecond paragraph, by an agent.\n")
  const response = await rooms.sync(root, {
    path, generation: open.generation, vector: encode(Y.encodeStateVector(peer)),
    update: encode(Y.encodeStateAsUpdate(peer, before)),
  })
  assert.equal(response.generation, open.generation)
  Y.applyUpdate(peer, Buffer.from(response.update, "base64"))
  const merged = "# Title\n\nFirst edited paragraph.\n\nSecond paragraph, by an agent.\n"
  assert.equal(text.toString(), merged)
  assert.equal(await readFile(file, "utf8"), merged)
})

test("a replaced room answers with its full state instead of failing", async t => {
  const root = await mkdtemp(join(tmpdir(), "idear-paseo-rooms-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = "Notes.md"
  await writeFile(join(root, path), "shared")
  const open = await createDocumentRooms().sync(root, { path })
  const peer = new Y.Doc()
  Y.applyUpdate(peer, Buffer.from(open.update, "base64"))
  peer.getText("markdown").insert(0, "lost ")
  // A daemon restart or plugin reload starts with no rooms.
  const restarted = createDocumentRooms()
  const response = await restarted.sync(root, {
    path, generation: open.generation, vector: encode(Y.encodeStateVector(peer)),
    update: encode(Y.encodeStateAsUpdate(peer)),
  })
  assert.notEqual(response.generation, open.generation)
  const fresh = new Y.Doc()
  Y.applyUpdate(fresh, Buffer.from(response.update, "base64"))
  assert.equal(fresh.getText("markdown").toString(), "shared")
  assert.equal(await readFile(join(root, path), "utf8"), "shared")
})
