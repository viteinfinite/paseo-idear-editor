import type {DatabaseTarget} from "./standalone.js"

export interface DatabaseDocumentTarget {
  repositoryId: string
  relativePath: string
}

const MAX_PATH_LENGTH = 1024
function validatePathText(value: string, allowEmpty = false): void {
  if ((!allowEmpty && !value) || value.length > MAX_PATH_LENGTH || /[\\\u0000-\u001f\u007f-\u009f:]/u.test(value) || value.startsWith("/")) {
    throw new Error("Choose a relative database folder inside this workspace")
  }
}
function validateComponent(component: string): void {
  if (component.toLowerCase() === ".git" || component.toLowerCase() === ".jj") {
    throw new Error("Repository metadata cannot be a database folder")
  }
}
function workspacePath(value: string, allowEmpty = false): string[] {
  validatePathText(value, allowEmpty)
  if (!value) return []
  const components = value.split("/")
  if (components.some(component => !component || component === "." || component === "..")) {
    throw new Error("The host document and folder paths must be workspace-relative")
  }
  components.forEach(validateComponent)
  return components
}

/** Markdown selects only a path. Workspace identity always comes from the host. */
export function resolveDatabaseBinding(document: DatabaseDocumentTarget, reference: string): DatabaseTarget {
  const components = workspacePath(document.relativePath).slice(0, -1)
  validatePathText(reference)
  const parts = reference.split("/")
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!
    if (!part) {
      // A trailing slash is harmless; doubled separators are ambiguous.
      if (index === parts.length - 1) continue
      throw new Error("Database references cannot contain empty path components")
    }
    if (part === ".") continue
    if (part === "..") {
      if (!components.length) throw new Error("The database reference leaves this workspace")
      components.pop()
      continue
    }
    validateComponent(part)
    components.push(part)
  }
  const directoryPath = components.join("/")
  if (directoryPath.length > MAX_PATH_LENGTH) throw new Error("The database path is too long")
  return {repositoryId: document.repositoryId, directoryPath}
}

/** A chooser selection becomes a portable reference from this document's folder. */
export function relativeDatabaseReference(documentPath: string, directoryPath: string): string {
  const from = workspacePath(documentPath).slice(0, -1)
  const to = workspacePath(directoryPath, true)
  let shared = 0
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared += 1
  const parts = [...from.slice(shared).map(() => ".."), ...to.slice(shared)]
  const reference = parts.length ? (parts[0] === ".." ? parts.join("/") : `./${parts.join("/")}`) : "./"
  if (reference.length > MAX_PATH_LENGTH) throw new Error("The database reference is too long")
  return reference
}
