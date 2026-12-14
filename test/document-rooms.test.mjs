import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as Y from "yjs"
import { createDocumentRooms } from "../server/document-rooms.mjs"

const encode = bytes => Buffer.from(bytes).toString("base64")

test("two editors merge concurrent edits, retry safely and detect an external write", async t => {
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
  await writeFile(file, "external edit")
  await assert.rejects(rooms.sync(root, requests[0]), /reopen/i)
  assert.equal(await readFile(file, "utf8"), "external edit")
  const reopened = await rooms.sync(root, { path })
  assert.notEqual(open.generation, reopened.generation)
})
