import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import * as Y from "yjs"
import { createWorkspace } from "./workspace.mjs"
import { applyTextEdits, textEdits } from "./text-edits.mjs"

// Leave room for base64 and the RPC envelope inside Paseo's frame budget.
const maxUpdateBytes = 2 * 1024 * 1024
const idleLifetime = 15 * 60 * 1000

function decode(value, name) {
  if (typeof value !== "string" || value.length > Math.ceil(maxUpdateBytes / 3) * 4) {
    throw new Error(`Invalid or oversized ${name}`)
  }
  const bytes = Buffer.from(value, "base64")
  if (!bytes.length || bytes.toString("base64") !== value) throw new Error(`Invalid ${name}`)
  return bytes
}

function encode(bytes) {
  if (bytes.length > maxUpdateBytes) throw new Error("Document exceeds the Paseo collaboration size limit")
  return Buffer.from(bytes).toString("base64")
}

function openRoom(file) {
  const doc = new Y.Doc()
  doc.getText("markdown").insert(0, file.source)
  encode(Y.encodeStateAsUpdate(doc))
  return { doc, generation: randomUUID(), version: file.version, lastUsed: Date.now() }
}

export function createDocumentRooms() {
  const rooms = new Map()
  const pending = new Map()

  async function exchange(key, workspace, request) {
    // Another program may write between our read and our save. Re-read and merge again.
    for (let attempt = 1; ; attempt++) {
      try {
        return await attemptExchange(key, workspace, request)
      } catch (error) {
        if (error?.code !== "IDEAR_CONFLICT" || attempt >= 3) throw error
      }
    }
  }

  async function attemptExchange(key, workspace, request) {
    const file = await workspace.readDocument(request.path)
    let room = rooms.get(key)
    if (!room) {
      room = openRoom(file)
      rooms.set(key, room)
    } else if (room.version !== file.version) {
      // Another program (an agent, Git, another editor) wrote the file. The room's
      // text is the last version we read or wrote, so merge the difference as a
      // peer edit: open editors receive it and keep their unsaved typing.
      const text = room.doc.getText("markdown")
      applyTextEdits(text, textEdits(text.toString(), file.source), "disk")
      room.version = file.version
    }
    room.lastUsed = Date.now()
    if ((request.update || request.vector || request.generation !== undefined) &&
        request.generation !== room.generation) {
      // This room replaced the one the editor joined (plugin reload, daemon restart,
      // idle eviction). Its Yjs updates cannot apply here, so send the full state;
      // the editor sees the new generation and rebases its draft onto it.
      return {
        generation: room.generation,
        vector: encode(Y.encodeStateVector(room.doc)),
        update: encode(Y.encodeStateAsUpdate(room.doc)),
      }
    }

    const vector = request.vector === undefined ? undefined : decode(request.vector, "state vector")
    let next = room.doc
    if (request.update !== undefined) {
      // Stage the update so a failed disk write cannot leak uncommitted changes to peers.
      next = new Y.Doc()
      Y.applyUpdate(next, Y.encodeStateAsUpdate(room.doc))
      Y.applyUpdate(next, decode(request.update, "document update"))
      encode(Y.encodeStateAsUpdate(next))
    }
    const response = {
      generation: room.generation,
      vector: encode(Y.encodeStateVector(next)),
      update: encode(Y.encodeStateAsUpdate(next, vector)),
    }

    if (next !== room.doc) {
      const source = next.getText("markdown").toString()
      if (source !== file.source) {
        const saved = await workspace.saveDocument(request.path, source, file.version)
        room.version = saved.version
      }
      room.doc.destroy()
      room.doc = next
    }
    return response
  }

  return {
    sync(root, request) {
      const key = resolve(root, request.path)
      for (const [id, room] of rooms) {
        if (Date.now() - room.lastUsed > idleLifetime && !pending.has(id)) {
          room.doc.destroy()
          rooms.delete(id)
        }
      }
      const previous = pending.get(key) ?? Promise.resolve()
      const current = previous.catch(() => {}).then(() => exchange(key, createWorkspace(root), request))
      pending.set(key, current)
      return current.finally(() => {
        if (pending.get(key) === current) pending.delete(key)
      })
    },
  }
}
