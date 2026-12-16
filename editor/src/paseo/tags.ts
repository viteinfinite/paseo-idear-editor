export function relativeFileHref(documentPath: string, file: string): string {
  const parent = documentPath.split("/").slice(0, -1)
  const target = file.split("/")
  while (parent.length && target.length > 1 && parent[0] === target[0]) {parent.shift(); target.shift()}
  // Prefix same-folder paths to keep a colon in a file name out of the scheme position.
  return (parent.length ? "../".repeat(parent.length) : "./") + target.map(encodeURIComponent).join("/")
}

/** A workspace Markdown file a link points to, relative to the document or to the workspace root. */
export function linkedWorkspaceFile(documentPath: string, href: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href) || href.startsWith("#")) return null
  let path: string
  try {path = decodeURIComponent(href.split(/[?#]/)[0])} catch {return null}
  if (!path) return null
  const parts = path.startsWith("/") ? [] : documentPath.split("/").slice(0, -1)
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (!parts.length) return null
      parts.pop()
    } else parts.push(part)
  }
  return parts.join("/") || null
}

const agentPrefix = "#paseo-agent/"

export function agentIdFromHref(href: string): string | null {
  if (!href.startsWith(agentPrefix)) return null
  try {return decodeURIComponent(href.slice(agentPrefix.length)) || null} catch {return null}
}
