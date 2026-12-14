import {isMap, isScalar, parseDocument, stringify} from "yaml"
import {createHash} from "node:crypto"

export function version(source) {
  return createHash("sha256").update(source).digest("hex")
}

function mapping(source, label, allowEmpty = false) {
  const document = parseDocument(source)
  if (document.errors.length) throw new Error(`Invalid ${label}: ${document.errors[0].message}`)
  if (!isMap(document.contents) && !(allowEmpty && document.contents === null)) {
    throw new Error(`${label} must contain a YAML mapping`)
  }
  return document
}

const reserved = new Set(["id", "filename", "path", "version", "body", "__proto__", "constructor", "prototype"])
function validField(field) {
  return typeof field === "string" && field.trim() && Buffer.byteLength(field) <= 128 &&
    /^[\p{L}\p{N}_ -]+$/u.test(field) && !reserved.has(field)
}
function validateValue(field, value) {
  const limit = field === "title" ? 512 : field === "due" ? 128 : 256
  if (!validField(field) || typeof value !== "string" || Buffer.byteLength(value) > limit ||
      /\p{Cc}/u.test(value) || (field === "title" && !value.trim())) {
    throw new Error("Invalid record field or value")
  }
}

export function markerMetadata(source) {
  const marker = mapping(source, ".idear").toJS()
  if (marker.database !== true) return null
  const properties = Object.create(null)
  const definitions = marker.properties === undefined ? {} : marker.properties
  if (!definitions || typeof definitions !== "object" || Array.isArray(definitions)) throw new Error("Invalid database properties")
  for (const [field, def] of Object.entries(definitions)) {
    if (!validField(field) || field === "title" || !def || !["select", "multiselect"].includes(def.type)) {
      throw new Error("Invalid .idear property definition")
    }
    const options = def.options === undefined ? [] : def.options
    if (!Array.isArray(options) || options.length > 1000 || options.some(option => typeof option !== "string" || !option.trim() || /\p{Cc}/u.test(option) || Buffer.byteLength(option) > 256)) {
      throw new Error("Invalid .idear property options")
    }
    properties[field] = {type: def.type, options}
  }
  return {properties, version: version(source)}
}

export function recordFilename(id) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid database record ID")
  return id + ".md"
}

function frontmatter(source) {
  const open = /^---(\r?\n)/.exec(source)
  if (!open) throw new Error("Record must start with YAML frontmatter")
  const close = /^---\r?$/gm
  close.lastIndex = open[0].length
  const end = close.exec(source)
  if (!end) throw new Error("Missing frontmatter closing delimiter")
  const start = open[0].length
  const yaml = source.slice(start, end.index)
  return {document: mapping(yaml, "record frontmatter", true), yaml, start, end: end.index, newline: open[1]}
}

export function parseRecord(id, source) {
  const filename = recordFilename(id)
  const {document, yaml} = frontmatter(source)
  const fields = document.toJS() ?? {}
  const properties = Object.create(null)
  const readOnlyFields = []
  const arrayFields = []
  for (const [field, value] of Object.entries(fields)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      readOnlyFields.push(field)
      continue
    }
    properties[field] = Array.isArray(value) ? value.map(item => JSON.stringify(item)).join(", ") : String(value ?? "")
    if (Array.isArray(value)) arrayFields.push(field)
    const node = document.get(field, true)
    if (!validField(field) || (value !== null && typeof value !== "string") || !isScalar(node) ||
        node.anchor || node.tag || /[\r\n]/.test(yaml.slice(node.range[0], node.range[1])) || /\p{Cc}/u.test(properties[field])) {
      readOnlyFields.push(field)
    }
  }
  const string = (key, fallback) => typeof fields[key] === "string" ? fields[key] : fallback
  const fallbackTitle = id.split(/[-_]/).filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1)).join(" ")
  return {
    id, filename, version: version(source), properties, readOnlyFields, arrayFields,
    title: string("title", fallbackTitle),
    status: string("status", "Draft"),
    owner: string("owner", "Unassigned"),
    channel: string("channel", "Unassigned"),
    priority: string("priority", "Low"),
    due: string("due", ""),
    tags: Array.isArray(fields.tags) ? fields.tags.filter(value => typeof value === "string") : [],
  }
}

export function patchRecord(id, source, fields, metadata) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields) || !Object.keys(fields).length) throw new Error("Choose record fields to update")
  const {document, yaml, start, end, newline} = frontmatter(source)
  const {readOnlyFields} = parseRecord(id, source)
  const replacements = []
  const appended = []
  for (const [field, value] of Object.entries(fields)) {
    validateValue(field, value)
    if (readOnlyFields.includes(field) || metadata.properties[field]?.type === "multiselect") throw new Error("Edit this property in the Markdown source")
    const node = document.get(field, true)
    if (node) {
      // YAML uses a zero-length scalar for an empty value. Supply the separating space.
      const [from, to] = node.range
      const space = from === to && yaml[from - 1] === ":" ? " " : ""
      replacements.push([from, to, space + JSON.stringify(value) + (yaml[to] === "#" ? " " : "")])
    } else {
      if (document.contents?.flow) throw new Error("Add fields to flow-style frontmatter in the Markdown source")
      appended.push(JSON.stringify(field) + ": " + JSON.stringify(value) + newline)
    }
  }
  let patched = yaml
  for (const [from, to, text] of replacements.sort((a, b) => b[0]-a[0])) {
    patched = patched.slice(0, from) + text + patched.slice(to)
  }
  const result = source.slice(0, start) + patched + appended.join("") + source.slice(end)
  const updated = parseRecord(id, result)
  if (Object.entries(fields).some(([field, val]) => updated.properties[field] !== val)) throw new Error("Cannot safely update this YAML field")
  return result
}

export function newRecordSource(metadata, field, value) {
  validateValue(field, value)
  if (field === "title" || metadata.properties[field]?.type === "multiselect") throw new Error("Choose a string grouping property")
  const fields = Object.create(null)
  fields.title = "Untitled"
  for (const [key, def] of Object.entries(metadata.properties)) fields[key] = def.type === "multiselect" ? [] : ""
  fields[field] = value
  return "---\n" + stringify(fields) + "---\n\n"
}
