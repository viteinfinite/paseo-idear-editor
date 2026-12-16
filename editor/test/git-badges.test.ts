import assert from "node:assert/strict"
import test from "node:test"
import {GitBadgeChecker, gitBadgeDescription, type GitBadgeState, type GitBadgeTarget} from "../src/workspace/git-badges.js"
import type {GitBadge} from "../src/workspace/workspace-api.js"

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((complete, fail) => {resolve = complete; reject = fail})
  return {promise, resolve, reject}
}

function target(path: string, shown: GitBadgeState[], overrides: Partial<GitBadgeTarget> = {}): GitBadgeTarget {
  return {repositoryId: "repo", path, isCurrent: () => true, isVisible: () => true, show: state => {shown.push(state)}, ...overrides}
}

const clean: GitBadge = {kind: "repository", changes: "clean"}
const modified: GitBadge = {kind: "repository", changes: "modified", ahead: 2}

test("reads visible badges one at a time and never overlaps cycles", async () => {
  const pending: Array<ReturnType<typeof deferred<GitBadge>>> = []
  let active = 0, maxActive = 0
  const checker = new GitBadgeChecker(async () => {
    active++; maxActive = Math.max(maxActive, active)
    const read = deferred<GitBadge>(); pending.push(read)
    try {return await read.promise} finally {active--}
  }, {isHidden: () => false, intervalMs: 60_000, soonMs: 60_000})
  const a: GitBadgeState[] = [], b: GitBadgeState[] = [], hidden: GitBadgeState[] = []
  checker.register(target("a", a))
  checker.register(target("b", b))
  checker.register(target("collapsed", hidden, {isVisible: () => false}))
  const cycle = checker.check()
  await checker.check()
  assert.equal(pending.length, 1)
  pending[0]!.resolve(clean); await new Promise(setImmediate)
  assert.equal(pending.length, 2)
  pending[1]!.resolve(modified); await cycle
  assert.equal(maxActive, 1)
  assert.deepEqual(a, [clean])
  assert.deepEqual(b, [modified])
  assert.deepEqual(hidden, [])
  checker.destroy()
})

test("a failed read keeps the last status, or shows unavailable when there is none", async () => {
  let fail = false
  const checker = new GitBadgeChecker(async (_, path) => {
    if (fail) throw new Error("index mid-write")
    return path === "known" ? modified : clean
  }, {isHidden: () => false, intervalMs: 60_000, soonMs: 60_000})
  const known: GitBadgeState[] = []
  checker.register(target("known", known))
  await checker.check()
  fail = true
  const fresh: GitBadgeState[] = []
  checker.register(target("fresh", fresh))
  await checker.check()
  assert.deepEqual(known, [modified, modified])
  assert.deepEqual(fresh, [{kind: "unavailable"}])

  // A re-rendered row shows the last known status immediately.
  const rerendered: GitBadgeState[] = []
  checker.register(target("known", rerendered))
  assert.deepEqual(rerendered, [modified])
  checker.destroy()
})

test("refresh, destroy, and disconnected badges drop in-flight results", async () => {
  let read = deferred<GitBadge>()
  let calls = 0
  const checker = new GitBadgeChecker(() => {calls++; return read.promise}, {isHidden: () => false, intervalMs: 60_000, soonMs: 60_000})
  const refreshed: GitBadgeState[] = []
  checker.register(target("a", refreshed))
  const cycle = checker.check()
  checker.reset()
  read.resolve(modified); await cycle
  assert.deepEqual(refreshed, [])

  read = deferred<GitBadge>()
  let connected = true
  const disconnected: GitBadgeState[] = []
  checker.register(target("a", disconnected, {isCurrent: () => connected}))
  const second = checker.check()
  connected = false
  read.resolve(modified); await second
  assert.deepEqual(disconnected, [])

  read = deferred<GitBadge>()
  const destroyed: GitBadgeState[] = []
  checker.register(target("b", destroyed))
  const third = checker.check()
  checker.destroy()
  read.resolve(modified); await third
  await checker.check()
  assert.deepEqual(destroyed, [])
  assert.equal(calls, 3)
})

test("hidden documents pause reads without accumulating re-rendered badges", async () => {
  let hidden = true, calls = 0
  const checker = new GitBadgeChecker(async () => {calls++; return clean}, {isHidden: () => hidden, intervalMs: 60_000, soonMs: 60_000})
  let pruned = 0
  for (let render = 0; render < 3; render++) {
    let current = true
    checker.register(target("a", [], {isCurrent: () => {if (!current) pruned++; return current}}))
    current = false
  }
  checker.register(target("a", []))
  assert.equal(pruned, 3)
  await checker.check()
  assert.equal(calls, 0)
  hidden = false
  await checker.check()
  assert.equal(calls, 1)
  checker.destroy()
})

test("descriptions state everything the tone and arrows say", () => {
  assert.equal(gitBadgeDescription({kind: "repository", changes: "modified", ahead: 2}), "Git repository · uncommitted changes · 2 commits to push")
  assert.equal(gitBadgeDescription({kind: "repository", changes: "clean", ahead: 0, behind: 1}), "Git repository · no local changes · 1 commit to pull (as of last fetch)")
  assert.equal(gitBadgeDescription({kind: "unavailable"}), "Git repository · status unavailable")
  assert.equal(gitBadgeDescription({kind: "none"}), "Not in a Git repository")
})
