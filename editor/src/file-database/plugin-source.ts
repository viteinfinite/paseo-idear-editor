import {MarkdownDocument} from "../markdown-document.js"
import {fileDatabaseViewPlugin, parseFileDatabaseViewConfig, type FileDatabaseViewConfig} from "../plugins/file-database-view.js"

/** Only the JSON body is replaced; authored fence spelling and surrounding bytes survive. */
export function patchDatabasePluginSource(raw: string, change: Partial<Pick<FileDatabaseViewConfig, "database" | "view" | "groupBy" | "groupOrder">>): {raw: string; body: string} {
  const block = MarkdownDocument.open(raw, {plugins: [fileDatabaseViewPlugin]}).pluginBlocks[0]
  if (!block || block.state !== "known") throw new Error("This database block cannot be edited")
  parseFileDatabaseViewConfig(block.rawBody)
  const payload = {...JSON.parse(block.rawBody), ...change}
  parseFileDatabaseViewConfig(JSON.stringify(payload))
  const lineEnding = raw.includes("\r\n") ? "\r\n" : "\n"
  const body = JSON.stringify(payload, null, 2).replace(/\n/g, lineEnding) + lineEnding
  return {raw: raw.slice(0, block.bodyRange.start) + body + raw.slice(block.bodyRange.end), body}
}
