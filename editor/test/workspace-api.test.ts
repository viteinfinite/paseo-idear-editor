import assert from "node:assert/strict"
import test from "node:test"
import {createWorkspaceApi} from "../src/workspace/workspace-api.js"

test("Sync forwards disabled autocommit to both folder and library transports", async () => {
  const calls: Array<[string, Record<string, unknown> | undefined]> = []
  const invoke = async (command: string, args?: Record<string, unknown>) => {calls.push([command, args]); return {createdCommit: null, pushed: true, warning: null}}
  const folder = createWorkspaceApi({invoke, folderContext: {kind: "folder", windowLabel: "one", contextId: "context", rootIdentity: "root"}})!
  const library = createWorkspaceApi({invoke, folderContext: {kind: "library", windowLabel: "two"}})!
  await folder.syncGitRepository!("context", "nested", false)
  await library.syncGitRepository!("repo", "nested", false)
  assert.deepEqual(calls, [
    ["sync_folder_git", {contextId: "context", relativePath: "nested", autocommit: false}],
    ["sync_repository_git", {repositoryId: "repo", relativePath: "nested", autocommit: false}],
  ])
})
import type {AccessibleRepository} from "../src/workspace/workspace-api.js"

/**
 * These tests pin the IPC contract. A mistyped command name or argument key
 * costs nothing at build time and fails at runtime in the packaged app, which
 * is the most expensive place to find it.
 */

interface Call {
  command: string
  args?: Record<string, unknown>
}

const recorder = (result: unknown = null) => {
  const calls: Call[] = []
  const invoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push(args === undefined ? {command} : {command, args})
    return result
  }
  return {calls, invoke}
}

const repository: AccessibleRepository = {
  repositoryId: 1351796604,
  ownerLogin: "viteinfinite",
  repositoryName: "personal-notes",
  private: true,
  installationId: 157822492,
  linked: false,
  repositoryLinkId: null,
  installationRequired: false,
  installUrl: null,
}

test("no api exists without a tauri host", () => {
  assert.equal(createWorkspaceApi({}), null)
})

test("session commands carry the names the rust side registers", async () => {
  const {calls, invoke} = recorder({signedIn: false, userId: null})
  const api = createWorkspaceApi({invoke})!

  await api.sessionStatus()
  await api.signIn()
  await api.signOut()
  await api.startGitHubLink()
  await api.gitHubLinkStatus()
  await api.listRepositories()
  await api.listLinkedWorkspaces()
  await api.listRepositoryDirectory("job-abc123", "content")

  assert.deepEqual(
    calls.map((call) => call.command),
    [
      "session_status",
      "sign_in",
      "sign_out",
      "start_github_link",
      "github_link_status",
      "list_accessible_repositories",
      "list_linked_workspaces",
      "list_repository_directory",
    ],
  )
  assert.deepEqual(calls[calls.length - 1]?.args, {
    repositoryId: "job-abc123",
    relativePath: "content",
  })
})

test("delete local repository sends the local repository id", async () => {
  const {calls, invoke} = recorder()
  await createWorkspaceApi({invoke})!.deleteLocalRepository("job-abc123")
  assert.deepEqual(calls[0], {
    command: "delete_local_repository",
    args: {repositoryId: "job-abc123"},
  })
})

test("workspace location commands use their fixed IPC names and arguments", async () => {
  const {calls, invoke} = recorder()
  const api = createWorkspaceApi({invoke})!

  await api.workspaceStorageMode()
  await api.chooseRepositoryDestination()
  await api.relocateRepository("job-abc123")
  await api.forgetRepository("job-abc123")

  assert.deepEqual(calls, [
    {command: "workspace_storage_mode"},
    {command: "choose_repository_destination"},
    {command: "relocate_repository", args: {repositoryId: "job-abc123"}},
    {command: "forget_repository", args: {repositoryId: "job-abc123"}},
  ])
})

test("open external url sends exactly the url", async () => {
  const {calls, invoke} = recorder()
  await createWorkspaceApi({invoke})!.openExternalUrl("https://github.com/apps/idear-os/installations/new")
  assert.deepEqual(calls[0], {
    command: "open_external_url",
    args: {url: "https://github.com/apps/idear-os/installations/new"},
  })
})

test("accessible account permissions URL survives the typed repository listing", async () => {
  const listing = {
    accounts: [{
      ownerLogin: "viteinfinite",
      accountType: "User",
      installationId: 157822492,
      installed: true,
      installUrl: null,
      managePermissionsUrl: "https://github.com/apps/idear-os/installations/new/permissions?suggested_target_id=157822492",
      repositories: [],
    }],
  }
  const {invoke} = recorder(listing)
  const result = await createWorkspaceApi({invoke})!.listRepositories()
  assert.equal(result.accounts[0]?.managePermissionsUrl, listing.accounts[0].managePermissionsUrl)
})

test("sign in sends no credentials across IPC", async () => {
  const {calls, invoke} = recorder({signedIn: true, userId: "u"})
  await createWorkspaceApi({invoke})!.signIn()
  assert.equal(calls[0]!.args, undefined)
})

test("linking sends the immutable repository id, not the name alone", async () => {
  const {calls, invoke} = recorder({repositoryLinkId: "link-1"})
  await createWorkspaceApi({invoke})!.linkRepository(repository)

  // Tauri maps these camelCase keys onto the snake_case parameters of
  // link_repository. A rename on either side breaks silently at runtime.
  assert.deepEqual(calls[0]!.args, {
    repositoryId: 1351796604,
    ownerLogin: "viteinfinite",
    repositoryName: "personal-notes",
  })
})

test("materialize builds the clone url from the repository, not from user input", async () => {
  const {calls, invoke} = recorder("/tmp/repositories/personal-notes")
  class FakeChannel<T> {
    onmessage: (message: T) => void = () => {}
  }

  const path = await createWorkspaceApi({invoke, channel: FakeChannel})!.materialize(
    repository,
    "link-1",
    null,
    () => {},
  )

  assert.equal(path, "/tmp/repositories/personal-notes")
  const args = calls[0]!.args as Record<string, unknown>
  assert.equal(calls[0]!.command, "materialize_linked_repository")
  assert.equal(args["repositoryUrl"], "https://github.com/viteinfinite/personal-notes.git")
  assert.equal(args["repositoryLinkId"], "link-1")
  assert.match(String(args["jobId"]), /^job-[a-z0-9]+-[a-z0-9]+$/)
  assert.equal(args["destinationPath"], null)
})

test("progress events reach the caller through the channel", async () => {
  const seen: unknown[] = []
  let channel: {onmessage: (message: unknown) => void} | undefined
  class FakeChannel<T> {
    onmessage: (message: T) => void = () => {}
    constructor() {
      channel = this as unknown as {onmessage: (message: unknown) => void}
    }
  }
  const invoke = async () => {
    channel!.onmessage({kind: "progress", received: 5, total: 10})
    return "/tmp/x"
  }

  await createWorkspaceApi({invoke, channel: FakeChannel})!.materialize(repository, "link-1", null, (e) =>
    seen.push(e),
  )
  assert.deepEqual(seen, [{kind: "progress", received: 5, total: 10}])
})

test("an absent event listener is not an error", async () => {
  // The deep-link signal is a convenience. A host that cannot deliver it must
  // not break linking, because polling is what actually resolves it.
  const {invoke} = recorder()
  const unsubscribe = await createWorkspaceApi({invoke})!.onLinkReturned(() => {})
  assert.equal(typeof unsubscribe, "function")
  unsubscribe()
})

test("the return signal subscribes to the event the rust side emits", async () => {
  const {invoke} = recorder()
  const listened: string[] = []
  const listen = async (event: string) => {
    listened.push(event)
    return () => {}
  }
  await createWorkspaceApi({invoke, listen})!.onLinkReturned(() => {})
  assert.deepEqual(listened, ["github-link-returned"])
})


test("conversion sends the selected repository and exact database folder", async () => {
  const {calls, invoke} = recorder({isDatabase: true})
  await createWorkspaceApi({invoke})!.convertFolderToDatabase!("repo-one", "content/nested")
  assert.deepEqual(calls, [{command: "convert_repository_to_database", args: {repositoryId: "repo-one", directoryPath: "content/nested"}}])
})


test("sidebar transfer commands are scoped to macOS folder contexts", async () => {
  const folderContext = {kind: "folder" as const, contextId: "folder-1", windowLabel: "editor-1"}
  const {invoke, calls} = recorder({kind: "moved", destinationRelativePath: "archive/note.md"})
  const mac = createWorkspaceApi({invoke, folderContext, platform: "MacIntel"})!
  await mac.moveRepositoryEntry!("other-root", "note.md", "archive")
  await mac.claimDroppedFiles!(["/Users/me/note.md"])
  await mac.importDroppedFiles!("other-root", "native-token", "archive")
  assert.deepEqual(calls, [
    {command: "move_folder_entry", args: {contextId: "folder-1", sourceRelativePath: "note.md", destinationDirectory: "archive"}},
    {command: "claim_folder_drop", args: {paths: ["/Users/me/note.md"]}},
    {command: "import_folder_drop", args: {contextId: "folder-1", token: "native-token", destinationDirectory: "archive"}},
  ])
  const other = createWorkspaceApi({invoke, folderContext, platform: "Win32"})!
  assert.equal(other.moveRepositoryEntry, undefined)
  assert.equal(other.importDroppedFiles, undefined)
})
