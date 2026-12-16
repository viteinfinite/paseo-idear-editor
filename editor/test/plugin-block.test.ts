import assert from "node:assert/strict"
import test from "node:test"
import {
  MarkdownDocument,
  type MarkdownBlockPlugin,
} from "../src/markdown-document.js"

const chartPlugin: MarkdownBlockPlugin<{kind: string}> = {
  id: "chart.v1",
  contentMode: "opaque",
  parseBody(source) {
    const value = JSON.parse(source) as {kind?: unknown}
    if (typeof value.kind !== "string") throw new Error("kind is required")
    return {kind: value.kind}
  },
}

test("registered fenced plugins expose semantic ranges without changing source", () => {
  const source = "# Report\n\n```md-plugin chart.v1\n{\"kind\":\"bar\"}\n```\n\nAfter\n"
  const document = MarkdownDocument.open(source, {plugins: [chartPlugin]})
  const plugin = document.pluginBlocks[0]

  assert.ok(plugin)
  assert.equal(plugin.pluginId, "chart.v1")
  assert.equal(plugin.state, "known")
  assert.equal(plugin.kind, "plugin")
  assert.deepEqual(plugin.model, {kind: "bar"})
  assert.equal(source.slice(plugin.openerRange.start, plugin.openerRange.end), "```md-plugin chart.v1\n")
  assert.equal(source.slice(plugin.bodyRange.start, plugin.bodyRange.end), "{\"kind\":\"bar\"}\n")
  assert.equal(source.slice(plugin.closerRange?.start, plugin.closerRange?.end), "```\n")
  assert.equal(document.source, source)
})

test("unknown plugins remain opaque, identifiable, and byte-identical", () => {
  const source = "~~~~md-plugin missing.widget\r\nraw: payload  \r\n~~~~~~\r\n"
  const document = MarkdownDocument.open(source)
  const plugin = document.pluginBlocks[0]

  assert.equal(plugin.state, "unknown")
  assert.equal(plugin.pluginId, "missing.widget")
  assert.equal(plugin.contentMode, "opaque")
  assert.equal(plugin.rawBody, "raw: payload  \r\n")
  assert.equal(document.source, source)
})

test("invalid and incomplete plugins never produce an executable model", () => {
  const invalid = MarkdownDocument.open("```md-plugin chart.v1\n{}\n```\n", {plugins: [chartPlugin]}).pluginBlocks[0]
  assert.equal(invalid.state, "invalid")
  assert.match(invalid.error ?? "", /kind is required/)
  assert.equal(invalid.model, undefined)

  let parseCount = 0
  const guardedPlugin: MarkdownBlockPlugin = {
    ...chartPlugin,
    parseBody(source) {
      parseCount += 1
      return source
    },
  }
  const document = MarkdownDocument.open("```md-plugin chart.v1\nnot closed", {plugins: [guardedPlugin]})
  const incomplete = document.pluginBlocks[0]
  assert.equal(incomplete.state, "incomplete")
  assert.equal(incomplete.locked, true)
  assert.equal(parseCount, 0)
  assert.throws(() => document.moveBlock(incomplete.id, null), /protected/)
})

test("only the strict reserved info string activates plugin semantics", () => {
  const source = [
    "```md-plugin",
    "{}",
    "```",
    "",
    "```md-plugin chart.v1 extra",
    "{}",
    "```",
  ].join("\n")
  const document = MarkdownDocument.open(source, {plugins: [chartPlugin]})
  assert.equal(document.pluginBlocks.length, 0)
  assert.equal(document.blocks.filter((block) => block.kind === "fenced-code").length, 2)
})

test("plugin payload edits are local and reparse the semantic model", () => {
  const source = "Before\n\n```md-plugin chart.v1\n{\"kind\":\"bar\"}\n```\n\nAfter\n"
  const document = MarkdownDocument.open(source, {plugins: [chartPlugin]})
  const plugin = document.pluginBlocks[0]
  document.applySourceEdits([{
    start: plugin.bodyRange.start,
    end: plugin.bodyRange.end,
    insert: "{\"kind\":\"line\"}\n",
  }])

  assert.equal(document.pluginBlocks[0].state, "known")
  assert.deepEqual(document.pluginBlocks[0].model, {kind: "line"})
  assert.equal(document.source, "Before\n\n```md-plugin chart.v1\n{\"kind\":\"line\"}\n```\n\nAfter\n")
})

test("plugin registries reject invalid and duplicate identifiers", () => {
  assert.throws(
    () => MarkdownDocument.open("", {plugins: [{...chartPlugin, id: "unsafe id"}]}),
    /Invalid plugin id/,
  )
  assert.throws(
    () => MarkdownDocument.open("", {plugins: [chartPlugin, chartPlugin]}),
    /Duplicate plugin id/,
  )
})
