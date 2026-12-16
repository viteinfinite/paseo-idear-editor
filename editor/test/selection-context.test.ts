import {strict as assert} from "node:assert"
import {test} from "node:test"
import {sameSelectionAgent} from "../src/selection-context/types.js"

test("a replacement foreground process cannot inherit a selection recipient", () => {
  const target = {name: "Codex", sessionId: "pty-1", identity: "pid42:started1"}
  assert.equal(sameSelectionAgent(target, {...target}), true)
  assert.equal(sameSelectionAgent(target, {...target, identity: "pid42:started2"}), false)
  assert.equal(sameSelectionAgent(target, {...target, sessionId: "pty-2"}), false)
  assert.equal(sameSelectionAgent(target, {...target, name: "Claude"}), false)
  assert.equal(sameSelectionAgent(target, null), false)
})
