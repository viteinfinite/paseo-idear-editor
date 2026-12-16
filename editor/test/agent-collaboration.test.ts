import assert from "node:assert/strict"
import test from "node:test"
import {ActivityBuffer, normalizeHookEvent, type HookEventV1} from "../src/agent-collaboration/activity.js"

function hookEvent(overrides: Partial<HookEventV1> = {}): HookEventV1 {
  return {
    schemaVersion: 1,
    nativeSessionId: "session-1",
    nativeSequence: 1,
    receivedAt: "2026-10-04T09:00:00.000Z",
    providerEvent: "PreToolUse",
    toolName: "Read",
    phase: "pre",
    pathState: "inside",
    relativePath: "docs/guide.md",
    toolUseId: "tool-1",
    agentId: "agent-1",
    ...overrides,
  }
}

test("hook normalization keeps safe event fields and drops invalid paths", () => {
  const unsafePath = normalizeHookEvent(hookEvent({relativePath: "../outside.md"}))
  if (!unsafePath) throw new Error("Expected the activity event to remain visible")
  assert.equal(unsafePath.relativePath, undefined)
  assert.equal(normalizeHookEvent({...hookEvent(), nativeSequence: -1}), null)
  assert.equal(normalizeHookEvent({...hookEvent(), phase: "cancel" as HookEventV1["phase"]}), null)
  assert.deepEqual(normalizeHookEvent({...hookEvent(), rawPrompt: "secret"}), hookEvent())
})

test("activity history evicts oldest entries at the count bound", () => {
  const buffer = new ActivityBuffer({maxEntries: 2, maxBytes: 4096})
  buffer.append(hookEvent({nativeSequence: 1}))
  buffer.append(hookEvent({nativeSequence: 2, phase: "success"}))
  buffer.append(hookEvent({nativeSequence: 3, phase: "failure"}))
  assert.deepEqual(buffer.list().map(event => event.nativeSequence), [2, 3])
  assert.equal(buffer.dropped, 1)
})

test("activity history enforces the normalized byte bound", () => {
  const event = hookEvent()
  const buffer = new ActivityBuffer({maxEntries: 100, maxBytes: 60})
  assert.equal(buffer.append(event), false)
  assert.deepEqual(buffer.list(), [])
  assert.equal(buffer.dropped, 1)
})

test("source needles are bounded, tool-gated and absent from activity history", () => {
  const event = normalizeHookEvent(hookEvent({toolName: "Edit", editOldText: "old\n\ttext", editNewText: "new", readOffset: 3}))!
  assert.equal(event.editOldText, "old\n\ttext")
  assert.equal(event.readOffset, undefined)
  const buffer = new ActivityBuffer()
  buffer.append(event)
  assert.equal(buffer.list()[0].editOldText, undefined)
  assert.equal(buffer.list()[0].editNewText, undefined)
  assert.equal(normalizeHookEvent(hookEvent({toolName: "Edit", editOldText: "é".repeat(4097)}))!.editOldText, undefined)
  assert.equal(normalizeHookEvent(hookEvent({toolName: "Edit", editOldText: "a\0b"}))!.editOldText, undefined)
})
