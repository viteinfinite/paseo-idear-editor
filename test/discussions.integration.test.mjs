import assert from "node:assert/strict"
import {randomUUID} from "node:crypto"
import {mkdtemp, mkdir, rm, symlink, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import path from "node:path"
import {test} from "node:test"
import {createDiscussions} from "../server/discussions.mjs"
import {createWorkspace} from "../server/workspace.mjs"

test("workspace colleagues and selection messages survive reload; retries deliver once", async t => {
  const temp = await mkdtemp(path.join(tmpdir(), "idear-discussions-"))
  t.after(() => rm(temp, {recursive: true, force: true}))
  const root = path.join(temp, "workspace")
  await mkdir(root)
  await writeFile(path.join(root, "Brief.md"), "Please review")
  await writeFile(path.join(root, "Notes.md"), "Context")
  const storePath = path.join(temp, "daemon")
  const documents = createWorkspace(root)
  let store = createDiscussions(storePath)
  t.after(() => store.close())
  const person = store.registerColleague("team", {name: "Robin"})
  assert.deepEqual(store.registerColleague("team", {name: " robin "}), person)
  const otherPerson = store.registerColleague("other", {name: "Robin"})
  assert.notEqual(person.id, otherPerson.id)

  const request = {requestId: randomUUID(), path: "Brief.md", location: "line 1",
    quote: "Please review", message: "@Robin See @Notes.md", files: ["Notes.md"], colleagues: [person.id]}
  await Promise.all([store.postDiscussion("team", documents, request), store.postDiscussion("team", documents, request)])
  store.close()
  store = createDiscussions(storePath)
  assert.deepEqual(store.listColleagues("team"), [person])
  const [stored, ...more] = store.listDiscussions("team")
  assert.equal(more.length, 0)
  assert.equal(stored.id, request.requestId)
  assert.equal(stored.quote, request.quote)
  assert.deepEqual(stored.colleagues, [person])
  assert.deepEqual(stored.files, ["Notes.md"])
  assert.deepEqual(store.listDiscussions("other"), [])
  await assert.rejects(store.postDiscussion("team", documents, {...request, message: "Other message"}), /different discussion/)
  await assert.rejects(store.postDiscussion("team", documents, {...request, colleagues: [otherPerson.id]}), /unavailable/)
  await symlink(path.join(temp, "daemon"), path.join(root, "alias"))
  await assert.rejects(store.postDiscussion("team", documents, {...request, requestId: randomUUID(), files: ["alias/private.md"]}))
  const next = await store.postDiscussion("team", documents, {...request, requestId: randomUUID(), colleagues: []})
  assert.deepEqual(store.listDiscussions("team", {before: next.id}).map(d => d.id), [stored.id])
  assert.throws(() => store.listDiscussions("other", {before: next.id}), /Unknown discussion/)
})
