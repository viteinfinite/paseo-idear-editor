import assert from "node:assert/strict"
import {randomUUID} from "node:crypto"
import {test} from "node:test"
import {submitSelection} from "../server/submit-selection.mjs"

const input = {
  requestId: randomUUID(), agents: ["reviewer"], path: "Notes.md", location: "lines 1–2",
  quote: "First\nSecond", message: "@Reviewer Can you check this?", files: ["Brief.md"], colleagues: [],
}

function fixture(changes = {}) {
  const snapshot = {id: "reviewer", workspaceId: "workspace", status: "running", ...changes}
  const posts = [], messages = [], reads = []
  const ref = {
    refresh: async () => ({agent: snapshot}),
    send: async (prompt, options) => {messages.push({prompt, options})},
  }
  const agents = {ref: id => {assert.equal(id, "reviewer"); return ref}}
  const documents = {readDocument: async path => {reads.push(path)}}
  const discussions = {postDiscussion: async (workspace, files, request) => {posts.push(request)}}
  return {ref, posts, messages, reads, documents, submit: args => submitSelection("workspace", documents, discussions, agents, args)}
}

test("an agent-only selection goes directly to its agent with its own stable queue receipt", async () => {
  const f = fixture()
  assert.equal((await f.submit(input)).agentId, "reviewer")
  assert.equal(f.posts.length, 0)
  assert.deepEqual(f.reads, ["Notes.md", "Brief.md"])
  assert.deepEqual(f.messages, [{
    prompt: "@Reviewer Can you check this?\n\nSelected passage in Notes.md (lines 1–2)\n> First\n> Second\n\nReferenced files\nBrief.md",
    options: {messageId: input.requestId, activeTurnBehavior: "queue"},
  }])
})

test("a closed agent session is still addressable because Paseo resumes it on send", async () => {
  const f = fixture({status: "closed"})
  assert.equal((await f.submit(input)).agentId, "reviewer")
  assert.equal(f.messages.length, 1)
})

test("invalid workspace agent or file cannot trigger an agent message", async () => {
  for (const change of [{workspaceId: "other"}, {id: "other"}, {archivedAt: "yesterday"}, {internal: true}, {background: true}]) {
    const f = fixture(change)
    await assert.rejects(f.submit({...input, colleagues: ["person"]}), /unavailable/)
    assert.equal(f.messages.length + f.posts.length, 0)
  }
  const f = fixture()
  f.documents.readDocument = async () => {throw new Error("Missing file")}
  await assert.rejects(f.submit(input), /Missing file/)
  assert.equal(f.messages.length, 0)
})

test("combined send reports a partial post and retries both operations with their original IDs", async () => {
  const f = fixture()
  const combined = {...input, colleagues: ["person"]}
  const messages = []
  f.ref.send = async (_, options) => {
    messages.push(options.messageId)
    if (messages.length === 1) throw new Error("Lost acknowledgement")
  }
  await assert.rejects(f.submit(combined), /Posted to workspace discussions.*delivery was not confirmed.*Lost acknowledgement/)
  assert.equal((await f.submit(combined)).agentId, "reviewer")
  assert.deepEqual(f.posts.map(r => r.requestId), [input.requestId, input.requestId])
  assert.deepEqual(messages, [input.requestId, input.requestId])

  const {agentId} = await f.submit({...combined, agents: []})
  assert.equal(agentId, undefined)
  assert.equal(messages.length, 2)
})
