import assert from "node:assert/strict"
import test from "node:test"
import * as Y from "yjs"
import {
  CollaborativeMarkdownDocument,
  synchronizeMarkdownDocuments,
} from "../src/collaborative-markdown-document.js"

function connectedPair(source: string): [CollaborativeMarkdownDocument, CollaborativeMarkdownDocument] {
  const leftDoc = new Y.Doc()
  const left = new CollaborativeMarkdownDocument({doc: leftDoc, source})
  const rightDoc = new Y.Doc()
  synchronizeMarkdownDocuments(leftDoc, rightDoc)
  return [left, new CollaborativeMarkdownDocument({doc: rightDoc})]
}

function converge(left: CollaborativeMarkdownDocument, right: CollaborativeMarkdownDocument): void {
  const leftUpdate = Y.encodeStateAsUpdate(left.doc)
  const rightUpdate = Y.encodeStateAsUpdate(right.doc)
  Y.applyUpdate(left.doc, rightUpdate)
  Y.applyUpdate(right.doc, leftUpdate)
}

test("concurrent Markdown typing converges without replacing either user's text", () => {
  const [left, right] = connectedPair("# Shared\n\nBody\n")
  const body = left.source.indexOf("Body")
  left.applySourceEdits([{start: body, end: body, insert: "Local "}])
  right.applySourceEdits([{start: body + 4, end: body + 4, insert: " remote"}])

  converge(left, right)

  assert.equal(left.source, right.source)
  assert.match(left.source, /Local Body remote/u)
})

test("relative positions remain attached after a concurrent insertion", () => {
  const [left, right] = connectedPair("abc")
  const caret = left.relativePosition(2)
  right.applySourceEdits([{start: 0, end: 0, insert: "X"}])
  converge(left, right)

  assert.equal(left.absolutePosition(caret), 3)
})

test("undo only tracks changes made by the local collaborative adapter", () => {
  const [left, right] = connectedPair("Body")
  left.applySourceEdits([{start: 0, end: 0, insert: "Local "}])
  right.applySourceEdits([{start: 4, end: 4, insert: " remote"}])
  converge(left, right)

  left.undo()

  assert.equal(left.source.includes("Local "), false)
  assert.equal(left.source.includes(" remote"), true)
})

test("a block id remains attached to its block after a remote insertion above it", () => {
  const [left, right] = connectedPair("# One\n\n# Two\n")
  const two = left.document.blocks.find((candidate) => candidate.fingerprint === "heading:Two")
  assert.ok(two)

  right.applySourceEdits([{start: 0, end: 0, insert: "# Inserted\n\n"}])
  converge(left, right)
  left.apply({type: "set-heading-level", blockId: two.id, level: 3})

  assert.equal(left.source, "# Inserted\n\n# One\n\n### Two\n")
})
