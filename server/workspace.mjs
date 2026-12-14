import {constants} from "node:fs"
import {link, mkdir, open, readdir, realpath, rename, rmdir, unlink} from "node:fs/promises"
import path from "node:path"
import {randomUUID} from "node:crypto"
import {markerMetadata, newRecordSource, parseRecord, patchRecord, recordFilename, version} from "./database-records.mjs"

const maxDocumentBytes = 4 * 1024 * 1024
const ignored = new Set(["node_modules"])
const pendingWrites = new Map()
const decode = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true})

/** A write lost a race with another program; callers may re-read and retry. */
function conflict() {
  return Object.assign(new Error("Document changed on disk; reload before saving"), {code: "IDEAR_CONFLICT"})
}

async function serialized(file, operation) {
  const prior = pendingWrites.get(file) ?? Promise.resolve()
  const run = prior.then(operation)
  const tail = run.catch(() => {})
  pendingWrites.set(file, tail)
  try {
    return await run
  } finally {
    if (pendingWrites.get(file) === tail) pendingWrites.delete(file)
  }
}

function segments(relative, allowRoot = false) {
  if (allowRoot && relative === "") return []
  if (typeof relative !== "string" || /[\\:\p{Cc}]/u.test(relative)) throw new Error("Invalid workspace path")
  const parts = relative.split("/")
  if (parts.some(part => !part || part.startsWith(".") || ignored.has(part))) throw new Error("Invalid workspace path")
  return parts
}

function validateMarkdownPath(relative) {
  segments(relative)
  if (!/\.md$/i.test(relative)) throw new Error("Choose a Markdown document")
}

function checkSource(source) {
  if (typeof source !== "string" || !source.isWellFormed() || Buffer.byteLength(source) > maxDocumentBytes) throw new Error("Document must be text within 4 MiB")
}

async function safeDirectory(root, relative) {
  const dir = path.join(root, ...segments(relative, true))
  if (await realpath(dir) !== dir) throw new Error("Workspace path contains a symbolic link")
  return dir
}

async function readFile(file, limit) {
  // Avoid following final symlinks or blocking on a FIFO supplied as a document.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid or oversized workspace file")
    const bytes = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < bytes.length) {
      const {bytesRead} = await handle.read(bytes, length, bytes.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== stat.size) throw new Error("File changed while being read")
    const source = decode.decode(bytes.subarray(0, length))
    return {source, version: version(source), mode: stat.mode & 0o777}
  } finally {
    await handle.close()
  }
}

async function writeTemporary(directory, source, mode, publish) {
  const temp = path.join(directory, ".idear-edit-" + randomUUID())
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(source)
      await handle.chmod(mode)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await publish(temp)
  } finally {
    await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error })
  }
}

// root is the workspace selected by the daemon, never a path supplied by the editor.
export function createWorkspace(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error("An absolute workspace root is required")
  const canonicalRoot = realpath(root)

  async function location(relative) {
    validateMarkdownPath(relative)
    const directory = relative.split("/").slice(0, -1).join("/")
    const parent = await safeDirectory(await canonicalRoot, directory)
    return {parent, directory, file: path.join(parent, path.basename(relative))}
  }

  async function readDocument(relative) {
    const {file} = await location(relative)
    const {source, version} = await readFile(file, maxDocumentBytes)
    return {source, version}
  }

  async function saveDocument(relative, source, expectedVersion) {
    checkSource(source)
    const {file, parent, directory} = await location(relative)
    return serialized(file, async () => {
      const current = await readFile(file, maxDocumentBytes)
      if (current.version !== expectedVersion) throw conflict()
      await writeTemporary(parent, source, current.mode, async temp => {
        await safeDirectory(await canonicalRoot, directory)
        if ((await readFile(file, maxDocumentBytes)).version !== expectedVersion) throw conflict()
        await rename(temp, file)
      })
      return {source, version: version(source)}
    })
  }

  async function metadata(directory) {
    const dir = await safeDirectory(await canonicalRoot, directory)
    const {source} = await readFile(path.join(dir, ".idear"), 64 * 1024)
    const result = markerMetadata(source)
    if (!result) throw new Error("This folder is not an Idear database")
    return result
  }

  async function index() {
    const files = []
    const databases = []
    const directories = [""]
    const warnings = []
    while (directories.length) {
      const directory = directories.pop()
      let dir, entries
      try {
        dir = await safeDirectory(await canonicalRoot, directory)
        entries = await readdir(dir, {withFileTypes: true})
      } catch (error) {
        if (!directory) throw error
        warnings.push("Could not index folder " + directory)
        continue
      }
      for (const entry of entries) {
        if (entry.name === ".idear" && entry.isFile()) {
          try {
            const marker = await readFile(path.join(dir, entry.name), 64 * 1024)
            if (markerMetadata(marker.source)) databases.push(directory)
          } catch {
            warnings.push("Could not read database marker " + path.posix.join(directory, entry.name))
          }
        }
        if (entry.name.startsWith(".") || ignored.has(entry.name) || /[\\:\p{Cc}]/u.test(entry.name)) continue
        const relative = path.posix.join(directory, entry.name)
        if (entry.isDirectory()) directories.push(relative)
        if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(relative)
      }
    }
    return {files: files.sort(), databases: databases.sort(), ...(warnings.length ? {warnings} : {})}
  }

  async function listDatabase(directory) {
    const current = await metadata(directory)
    const dir = await safeDirectory(await canonicalRoot, directory)
    const entries = await readdir(dir, {withFileTypes: true})
    const names = entries.filter(entry => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".md"))
      .map(entry => entry.name).sort()
    const records = []
    for (const name of names) {
      const {source} = await readDocument(path.posix.join(directory, name))
      records.push(parseRecord(name.slice(0, -3), source))
    }
    return {records, metadata: current}
  }

  async function updateRecord({directoryPath, recordId, fields, expectedVersion}) {
    const database = await metadata(directoryPath)
    const relative = path.posix.join(directoryPath, recordFilename(recordId))
    const {source, version} = await readDocument(relative)
    if (version !== expectedVersion) throw new Error("Record changed on disk; reload before saving")
    const patched = patchRecord(recordId, source, fields, database)
    if ((await metadata(directoryPath)).version !== database.version) throw new Error("Database changed; reload before saving")
    await saveDocument(relative, patched, expectedVersion)
    return parseRecord(recordId, patched)
  }

  async function createDatabase({directoryPath}) {
    const parts = segments(directoryPath)
    const name = parts.pop()
    const parent = await safeDirectory(await canonicalRoot, parts.join("/"))
    const directory = path.join(parent, name)
    // mkdir is exclusive. Never convert or change metadata in an existing folder.
    await mkdir(directory)
    const marker = "database: true\nproperties:\n  status: {type: select, options: [Draft]}\n"
    try {
      await writeTemporary(directory, marker, 0o600, async temp => {
        await safeDirectory(await canonicalRoot, directoryPath)
        await link(temp, path.join(directory, ".idear"))
      })
    } catch (error) {
      // Only remove an empty directory, preserving anything added concurrently.
      await rmdir(directory).catch(cleanupError => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(cleanupError.code)) throw cleanupError
      })
      throw error
    }
    return {directoryPath, metadata: markerMetadata(marker)}
  }

  async function createRecord({directoryPath, field, value, expectedVersion}) {
    const {records, metadata: database} = await listDatabase(directoryPath)
    if (database.version !== expectedVersion) throw new Error("Database metadata changed; reload before adding a record")
    if (records.some(record => record.readOnlyFields.includes(field))) throw new Error("Choose an editable grouping property")
    const source = newRecordSource(database, field, value)
    const dir = await safeDirectory(await canonicalRoot, directoryPath)
    const occupied = new Set(records.map(record => record.id))
    for (let n = 1; n <= 10000; n++) {
      const id = n === 1 ? "untitled" : "untitled-" + n
      if (occupied.has(id)) continue
      try {
        await writeTemporary(dir, source, 0o600, async temp => {
          if ((await metadata(directoryPath)).version !== expectedVersion) throw new Error("Database metadata changed; reload before adding a record")
          await link(temp, path.join(dir, recordFilename(id)))
        })
        return parseRecord(id, source)
      } catch (error) {
        if (error.code !== "EEXIST") throw error
      }
    }
    throw new Error("No available Untitled filename")
  }

  return {index, readDocument, saveDocument, listDatabase, updateRecord, createDatabase, createRecord}
}
