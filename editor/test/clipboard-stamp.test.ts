import assert from "node:assert/strict"
import test from "node:test"
import {CLIPBOARD_STAMP, STAMP_STORAGE_KEY, copiedByEditor, stampClipboardElement, stampsFor} from "../src/editor/clipboard-stamp.js"

function memoryStorage() {
  const items = new Map<string, string>()
  return {items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) }}
}

test("the clipboard stamp is stable within a day and rotates daily, accepting yesterday's", () => {
  const storage = memoryStorage()
  const first = stampsFor(storage, 100)
  assert.match(first.current, /^[\da-f]{32}$/u)
  assert.deepEqual(stampsFor(storage, 100), first)
  const next = stampsFor(storage, 101)
  assert.notEqual(next.current, first.current)
  assert.deepEqual(next.accepted, [next.current, first.current])
  // After two days, the older stamps are gone.
  const later = stampsFor(storage, 103)
  assert.deepEqual(later.accepted, [later.current])
})

test("a malformed stored stamp is replaced", () => {
  const storage = memoryStorage()
  for (const stored of ["not json", JSON.stringify({value: "short", day: 5}), JSON.stringify({value: "g".repeat(32), day: 5})]) {
    storage.items.set(STAMP_STORAGE_KEY, stored)
    const stamps = stampsFor(storage, 5)
    assert.match(stamps.current, /^[\da-f]{32}$/u)
    assert.deepEqual(stamps.accepted, [stamps.current])
  }
})

test("without storage the stamp lasts the page load", () => {
  // Node has no localStorage here, so the per-load stamp is used.
  const attributes: Record<string, string> = {}
  stampClipboardElement({setAttribute: (name: string, value: string) => { attributes[name] = value }} as unknown as Element)
  const element = {getAttribute: (name: string) => attributes[name] ?? null}
  assert.match(attributes[CLIPBOARD_STAMP], /^[\da-f]{32}$/u)
  assert.equal(copiedByEditor(element), true)
  assert.equal(copiedByEditor({getAttribute: () => "0".repeat(32)}), false)
})
