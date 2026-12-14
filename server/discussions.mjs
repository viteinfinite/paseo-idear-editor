import {randomUUID} from "node:crypto"
import {mkdirSync} from "node:fs"
import {homedir} from "node:os"
import path from "node:path"
import {DatabaseSync} from "node:sqlite"

function defaultDirectory() {
  const home = process.env.PASEO_HOME || path.join(homedir(), ".paseo")
  const expanded = home === "~" ? homedir() : home.replace(/^~\//, () => homedir() + "/")
  return path.join(path.resolve(expanded), "idear-editor")
}

// Shared labels and posts belong to this daemon's workspace, outside its tracked files.
// A public label is a mention target, never an authentication or private delivery claim.
export function createDiscussions(directory = defaultDirectory()) {
  let connection
  function database() {
    if (connection) return connection
    mkdirSync(directory, {recursive: true, mode: 0o700})
    const db = new DatabaseSync(path.join(directory, "discussions.sqlite"))
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS colleagues (
          workspace TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, normalized TEXT NOT NULL,
          PRIMARY KEY(workspace, id), UNIQUE(workspace, normalized)
        );
        CREATE TABLE IF NOT EXISTS discussions (
          sequence INTEGER PRIMARY KEY, workspace TEXT NOT NULL, id TEXT NOT NULL,
          date TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(workspace, id)
        );
        CREATE INDEX IF NOT EXISTS discussion_page ON discussions(workspace, sequence);
      `)
    } catch (error) {
      db.close()
      throw error
    }
    connection = db
    return db
  }

  function registerColleague(workspace, {name}) {
    name = name.normalize("NFC").trim()
    if (!name || name.length > 80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw new Error("Enter a display name of 1–80 characters")
    const normalized = name.toLowerCase()
    const db = database()
    db.prepare(`INSERT INTO colleagues(workspace, id, name, normalized) VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace, normalized) DO NOTHING`).run(workspace, randomUUID(), name, normalized)
    return {...db.prepare("SELECT id, name FROM colleagues WHERE workspace = ? AND normalized = ?").get(workspace, normalized)}
  }

  function listColleagues(workspace) {
    return database().prepare("SELECT id, name FROM colleagues WHERE workspace = ? ORDER BY normalized")
      .all(workspace).map(row => ({...row}))
  }

  async function postDiscussion(workspace, documents, request) {
    const {requestId, path, location, quote, message} = request
    if (!quote.trim() || !message.trim()) throw new Error("Select a passage and enter a message")
    const files = [...new Set(request.files)]
    const db = database()
    const lookup = db.prepare("SELECT id, name FROM colleagues WHERE workspace = ? AND id = ?")
    const colleagues = [...new Set(request.colleagues)].map(id => {
      const row = lookup.get(workspace, id)
      if (!row) throw new Error("A mentioned colleague is unavailable in this workspace")
      return {...row}
    })
    const payload = JSON.stringify({path, location, quote, message, files, colleagues})
    if (Buffer.byteLength(payload) > 48 * 1024) throw new Error("Shorten the selected passage or message before sharing")
    const existing = db.prepare("SELECT payload FROM discussions WHERE workspace = ? AND id = ?")
    function acknowledge() {
      if (existing.get(workspace, requestId)?.payload !== payload) {
        throw new Error("This request already shared a different discussion")
      }
      return {id: requestId}
    }
    if (existing.get(workspace, requestId)) return acknowledge()
    // Resolve each reference against the trusted workspace, including symlink checks.
    for (const relativePath of new Set([path, ...files])) await documents.readDocument(relativePath)
    db.prepare(`INSERT INTO discussions(workspace, id, date, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace, id) DO NOTHING`).run(workspace, requestId, new Date().toISOString(), payload)
    return acknowledge()
  }

  function listDiscussions(workspace, {before} = {}) {
    const db = database()
    let sequence = Number.MAX_SAFE_INTEGER
    if (before) {
      const row = db.prepare("SELECT sequence FROM discussions WHERE workspace = ? AND id = ?").get(workspace, before)
      if (!row) throw new Error("Unknown discussion in this workspace")
      sequence = row.sequence
    }
    return db.prepare(`SELECT id, date, payload FROM discussions WHERE workspace = ? AND sequence < ?
      ORDER BY sequence DESC LIMIT 40`).all(workspace, sequence)
      .map(row => ({id: row.id, date: row.date, ...JSON.parse(row.payload)}))
  }

  return {registerColleague, listColleagues, postDiscussion, listDiscussions, close() {connection?.close(); connection = undefined}}
}
