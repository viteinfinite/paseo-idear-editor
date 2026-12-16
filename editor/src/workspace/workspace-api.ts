import {folderWindowContext} from "../folder-windows/context.js"
import {tauriInvoke} from "../runtime-mode.js"

/**
 * Typed view of the workspace Tauri commands.
 *
 * Every credential lives in Rust: the WebView's content security policy grants
 * it no network access, so nothing here ever holds a token. What crosses IPC is
 * only what a person is allowed to see — whether a session exists, which
 * repositories they may reach, and how a clone is progressing.
 */

export interface SessionStatus {
  signedIn: boolean
  userId: string | null
}

export interface AccessibleRepository {
  repositoryId: number
  ownerLogin: string
  repositoryName: string
  private: boolean
  installationId: number | null
  linked: boolean
  repositoryLinkId: string | null
  installationRequired: boolean
  installUrl: string | null
}

export interface AccessibleAccount {
  ownerLogin: string
  accountType: string
  installationId: number | null
  installed: boolean
  installUrl: string | null
  managePermissionsUrl: string
  repositories: AccessibleRepository[]
}

export interface AccessibleRepositories {
  accounts: AccessibleAccount[]
}

/** A repository already cloned on this device, with an `origin` remote. */
export interface LinkedWorkspace {
  repositoryId: string
  ownerLogin: string
  repositoryName: string
  /** Root-relative path to the repository's README, or `null` if it has none yet. */
  homePath: string | null
  /** Absolute working-tree root, retained even when the folder is unavailable. */
  path: string
  available: boolean
  storageMode?: "appManaged" | "userChosen"
}

/** One entry in a repository directory listing. */
export interface DirectoryEntry {
  name: string
  /** Root-relative path, safe to pass back to `listRepositoryDirectory` or a document command. */
  path: string
  isDirectory: boolean
  isDatabase?: boolean
  metadataError?: string
  /** Folders only: `repository` when it contains `.git`, `none` outside any repository, absent inside one. */
  git?: "repository" | "none"
}

export type GitChanges = "clean" | "modified" | "untracked" | "conflicted"

/** Read-only Git state of a repository folder or heading (spec 054). */
export type GitBadge =
  | {kind: "none"}
  | {kind: "repository"; changes: GitChanges; ahead?: number; behind?: number; idearManaged?: boolean; syncUnavailable?: string}

export type EntryMoveResult =
  | {kind: "moved" | "unchanged"; destinationRelativePath: string; warning?: string}
  | {kind: "needsReview"; destinationRelativePath: string; error: string}
export type DropClaim = {token: string; entries: Array<{id: string; name: string}>}
export type DropImportOutcome =
  | {kind: "moved"; id: string; name: string; destinationRelativePath: string; warning?: string}
  | {kind: "copiedSourceRetained"; id: string; name: string; destinationRelativePath: string; cleanupError: string}
  | {kind: "failed"; id: string; name: string; stage: string; error: string}
  | {kind: "notAttempted"; id: string; name: string; reason: string}

export interface RepositoryLink {
  repositoryLinkId: string
  repositoryId: number
  ownerLogin: string
  repositoryName: string
  installationRequired: boolean
  installUrl: string | null
  alreadyLinked: boolean
}

export type MaterializationEvent =
  | {kind: "progress"; received: number; total: number}
  | {kind: "completed"; path: string}
  | {kind: "failed"; message: string}
  | Record<string, unknown>

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>
type ChannelCtor = new <T>() => {onmessage: (message: T) => void}
type Listen = (event: string, handler: () => void) => Promise<() => void>

interface TauriWindow extends Window {
  __TAURI__?: {core?: {Channel?: ChannelCtor}; event?: {listen?: Listen}}
}

export interface WorkspaceApi {
  sessionStatus(): Promise<SessionStatus>
  signIn(): Promise<SessionStatus>
  signOut(): Promise<SessionStatus>
  startGitHubLink(): Promise<void>
  gitHubLinkStatus(): Promise<boolean>
  listRepositories(): Promise<AccessibleRepositories>
  /** Every repository already cloned on this device, newest data on each call. */
  listLinkedWorkspaces(): Promise<LinkedWorkspace[]>
  workspaceStorageMode(): Promise<"userChosen" | "appManaged">
  chooseRepositoryDestination(): Promise<string | null>
  /** Lists one directory level; `relativePath: ""` means the repository root. */
  listRepositoryDirectory(repositoryId: string, relativePath: string): Promise<DirectoryEntry[]>
  /** Absent without a native host, so browser-only mode shows no Git badges. */
  readGitBadge?(repositoryId: string, relativePath: string): Promise<GitBadge>
  /** Fetch, fast-forward, and push a repository folder (spec 055). Absent without a native host. */
  syncGitRepository?(repositoryId: string, relativePath: string, autocommit?: boolean): Promise<SyncOutcome | void>
  /** Background fetch that refreshes remote-tracking refs only, without hooks (spec 055). */
  fetchGitRepository?(repositoryId: string, relativePath: string): Promise<void>
  convertFolderToDatabase?(repositoryId: string, directoryPath: string): Promise<void>
  createRepositoryFolder(repositoryId: string, relativePath: string): Promise<void>
  trashRepositoryEntry(repositoryId: string, relativePath: string): Promise<void>
  moveRepositoryEntry?(repositoryId: string, sourceRelativePath: string, destinationDirectory: string): Promise<EntryMoveResult>
  revealRepositoryEntry?(repositoryId: string, relativePath: string): Promise<void>
  claimDroppedFiles?(paths: string[]): Promise<DropClaim>
  importDroppedFiles?(repositoryId: string, token: string, destinationDirectory: string): Promise<DropImportOutcome[]>
  deleteLocalRepository(repositoryId: string): Promise<void>
  relocateRepository(repositoryId: string, destinationPath?: string): Promise<string>
  forgetRepository(repositoryId: string): Promise<void>
  /** Opens a URL in the system browser. `window.open` silently no-ops inside Tauri's WebView. */
  openExternalUrl(url: string): Promise<void>
  linkRepository(repository: AccessibleRepository): Promise<RepositoryLink>
  materialize(
    repository: AccessibleRepository,
    repositoryLinkId: string,
    destinationPath: string | null,
    onEvent: (event: MaterializationEvent) => void,
  ): Promise<string>
  /** Resolves when the deep-link return signal arrives, if the host can deliver one. */
  onLinkReturned(handler: () => void): Promise<() => void>
}

export interface WorkspaceApiOptions {
  platform?: string
  folderContext?: typeof folderWindowContext
  invoke?: Invoke
  channel?: ChannelCtor
  listen?: Listen
}

export interface SyncOutcome {createdCommit?: string | null; pushed: boolean; warning?: string | null}

export class WorkspaceUnavailableError extends Error {}

export function createWorkspaceApi(options: WorkspaceApiOptions = {}): WorkspaceApi | null {
  const tauri = typeof window === "undefined" ? undefined : (window as TauriWindow).__TAURI__
  const invoke = options.invoke ?? tauriInvoke(typeof window === "undefined" ? undefined : window)
  if (!invoke) return null
  const channel = options.channel ?? tauri?.core?.Channel
  const listen = options.listen ?? tauri?.event?.listen

  const context = options.folderContext ?? folderWindowContext
  const contextId = context?.kind === "folder" ? context.contextId : undefined
  const platform = options.platform ?? (typeof navigator === "undefined" ? "" : navigator.platform)
  const supportsSidebarTransfers = Boolean(contextId && /Mac/u.test(platform))
  const linkedRepositoryId = context?.kind === "folder" ? context.linkedRepositoryId : undefined
  const jobId = () => `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

  return {
    sessionStatus: () => invoke("session_status") as Promise<SessionStatus>,
    signIn: () => invoke("sign_in") as Promise<SessionStatus>,
    signOut: () => invoke("sign_out") as Promise<SessionStatus>,
    startGitHubLink: () => invoke("start_github_link") as Promise<void>,
    gitHubLinkStatus: () => invoke("github_link_status") as Promise<boolean>,
    listRepositories: () => invoke("list_accessible_repositories") as Promise<AccessibleRepositories>,
    listLinkedWorkspaces: () => contextId ? Promise.resolve([{repositoryId: contextId, ownerLogin: context!.root ?? "", repositoryName: context!.displayName ?? "Folder", homePath: null, path: context!.root ?? "", available: true}]) : invoke("list_linked_workspaces") as Promise<LinkedWorkspace[]>,
    workspaceStorageMode: () => invoke("workspace_storage_mode") as Promise<"userChosen" | "appManaged">,
    chooseRepositoryDestination: () =>
      invoke("choose_repository_destination") as Promise<string | null>,
    listRepositoryDirectory: (repositoryId, relativePath) =>
      invoke(contextId ? "list_folder_directory" : "list_repository_directory", contextId ? {contextId, relativePath} : {repositoryId, relativePath}) as Promise<DirectoryEntry[]>,
    readGitBadge: (repositoryId, relativePath) =>
      invoke(contextId ? "read_folder_git_badge" : "read_repository_git_badge", contextId ? {contextId, relativePath} : {repositoryId, relativePath}) as Promise<GitBadge>,
    syncGitRepository: async (repositoryId, relativePath, autocommit = true) => {
      const result = await invoke(contextId ? "sync_folder_git" : "sync_repository_git", contextId ? {contextId, relativePath, autocommit} : {repositoryId, relativePath, autocommit})
      if (result && typeof result === "object" && "pushed" in result) return result as SyncOutcome
    },
    fetchGitRepository: async (repositoryId, relativePath) => {
      await invoke(contextId ? "fetch_folder_git" : "fetch_repository_git", contextId ? {contextId, relativePath} : {repositoryId, relativePath})
    },
    convertFolderToDatabase: async (repositoryId, directoryPath) => {
      await invoke(contextId ? "convert_folder_to_database" : "convert_repository_to_database", contextId ? {contextId, directoryPath} : {repositoryId, directoryPath})
    },
    createRepositoryFolder: (repositoryId, relativePath) => invoke(contextId && !linkedRepositoryId ? "create_folder_directory" : "create_repository_folder", contextId && !linkedRepositoryId ? {contextId, relativePath} : {repositoryId: linkedRepositoryId ?? repositoryId, relativePath}) as Promise<void>,
    trashRepositoryEntry: (repositoryId, relativePath) => invoke(contextId && !linkedRepositoryId ? "trash_folder_entry" : "trash_repository_entry", contextId && !linkedRepositoryId ? {contextId, relativePath} : {repositoryId: linkedRepositoryId ?? repositoryId, relativePath}) as Promise<void>,
    ...(supportsSidebarTransfers ? {
      moveRepositoryEntry: (_repositoryId: string, sourceRelativePath: string, destinationDirectory: string) =>
        invoke("move_folder_entry", {contextId, sourceRelativePath, destinationDirectory}) as Promise<EntryMoveResult>,
      revealRepositoryEntry: (_repositoryId: string, relativePath: string) =>
        invoke("reveal_folder_entry", {contextId, relativePath}) as Promise<void>,
      claimDroppedFiles: (paths: string[]) => invoke("claim_folder_drop", {paths}) as Promise<DropClaim>,
      importDroppedFiles: (_repositoryId: string, token: string, destinationDirectory: string) =>
        invoke("import_folder_drop", {contextId, token, destinationDirectory}) as Promise<DropImportOutcome[]>,
    } : {}),
    deleteLocalRepository: (repositoryId) =>
      invoke("delete_local_repository", {repositoryId}) as Promise<void>,
    relocateRepository: (repositoryId, destinationPath) =>
      invoke("relocate_repository", {repositoryId, ...(destinationPath ? {destinationPath} : {})}) as Promise<string>,
    forgetRepository: (repositoryId) =>
      invoke("forget_repository", {repositoryId}) as Promise<void>,
    openExternalUrl: (url) => invoke("open_external_url", {url}) as Promise<void>,
    linkRepository: (repository) =>
      invoke("link_repository", {
        repositoryId: repository.repositoryId,
        ownerLogin: repository.ownerLogin,
        repositoryName: repository.repositoryName,
      }) as Promise<RepositoryLink>,

    async materialize(repository, repositoryLinkId, destinationPath, onEvent) {
      if (!channel) throw new WorkspaceUnavailableError("progress channel unavailable")
      const events = new channel<MaterializationEvent>()
      events.onmessage = onEvent
      return (await invoke("materialize_linked_repository", {
        repositoryUrl: `https://github.com/${repository.ownerLogin}/${repository.repositoryName}.git`,
        repositoryLinkId,
        jobId: jobId(),
        destinationPath,
        events,
      })) as string
    },

    async onLinkReturned(handler) {
      // The signal is a convenience. When the host cannot deliver it, polling
      // still resolves the link, so an absent listener is not an error.
      if (!listen) return () => {}
      return listen("github-link-returned", handler)
    },
  }
}
