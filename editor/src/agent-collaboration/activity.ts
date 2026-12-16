export type HookPhase = "pre" | "success" | "failure"

export type HookEventV1 = {
  schemaVersion: 1
  nativeSessionId: string
  nativeSequence: number
  receivedAt: string
  providerEvent: string
  providerSessionId?: string
  agentId?: string
  toolUseId?: string
  toolName: string
  phase: HookPhase
  relativePath?: string
  readOffset?: number
  readLimit?: number
  editOldText?: string
  editNewText?: string
  pathState: "inside" | "outside" | "unknown"
}

export type ActivityLimits = {maxEntries?: number; maxBytes?: number}

const DEFAULT_MAX_ENTRIES = 100
const DEFAULT_MAX_BYTES = 256 * 1024
const MAX_ID_LENGTH = 128
const MAX_TOOL_LENGTH = 64
const MAX_PATH_LENGTH = 1024

function boundedText(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) ? value : null
}

function safeRelativePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH) return null
  if (value.startsWith("/") || value.includes("\\") || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return null
  const parts = value.split("/")
  if (parts.some(part => part === "" || part === "." || part === "..")) return null
  return value
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  return boundedText(value, MAX_ID_LENGTH) ?? undefined
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}
function editText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 8192 && !value.includes("\0")
    && new TextEncoder().encode(value).byteLength <= 8192 ? value : undefined
}

export function normalizeHookEvent(value: unknown): HookEventV1 | null {
  if (!value || typeof value !== "object") return null
  const input = value as Record<string, unknown>
  if (input.schemaVersion !== 1
    || typeof input.nativeSequence !== "number" || !Number.isSafeInteger(input.nativeSequence) || input.nativeSequence < 0
    || typeof input.receivedAt !== "string" || input.receivedAt.length > 64 || !Number.isFinite(Date.parse(input.receivedAt))
    || (input.phase !== "pre" && input.phase !== "success" && input.phase !== "failure")
    || (input.pathState !== "inside" && input.pathState !== "outside" && input.pathState !== "unknown")) return null
  const nativeSessionId = boundedText(input.nativeSessionId, MAX_ID_LENGTH)
  const providerEvent = boundedText(input.providerEvent, MAX_TOOL_LENGTH)
  const toolName = boundedText(input.toolName, MAX_TOOL_LENGTH)
  if (!nativeSessionId || !providerEvent || !toolName) return null

  const relativePath = input.pathState === "inside" ? safeRelativePath(input.relativePath) ?? undefined : undefined
  const readOffset = toolName === "Read" ? positiveInteger(input.readOffset) : undefined
  const readLimit = toolName === "Read" ? positiveInteger(input.readLimit) : undefined
  const editOldText = toolName === "Edit" ? editText(input.editOldText) : undefined
  const editNewText = toolName === "Edit" ? editText(input.editNewText) : undefined
  return {
    schemaVersion: 1,
    nativeSessionId,
    nativeSequence: input.nativeSequence,
    receivedAt: input.receivedAt,
    providerEvent,
    ...(optionalText(input.providerSessionId) ? {providerSessionId: optionalText(input.providerSessionId)} : {}),
    ...(optionalText(input.agentId) ? {agentId: optionalText(input.agentId)} : {}),
    ...(optionalText(input.toolUseId) ? {toolUseId: optionalText(input.toolUseId)} : {}),
    toolName,
    phase: input.phase,
    pathState: input.pathState,
    ...(relativePath ? {
      relativePath,
      ...(readOffset ? {readOffset} : {}),
      ...(readLimit ? {readLimit} : {}),
      ...(editOldText ? {editOldText} : {}),
      ...(editNewText ? {editNewText} : {}),
    } : {}),
  }
}

function encodedSize(event: HookEventV1): number {
  return new TextEncoder().encode(JSON.stringify(event)).byteLength
}

/** In-memory activity history for one native terminal session. */
export class ActivityBuffer {
  private readonly events: Array<{event: HookEventV1; bytes: number}> = []
  private totalBytes = 0
  private droppedCount = 0
  private readonly maxEntries: number
  private readonly maxBytes: number

  constructor(limits: ActivityLimits = {}) {
    this.maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES
  }

  append(event: HookEventV1): boolean {
    // Source needles are transient presence input, never activity history.
    const {editOldText: _old, editNewText: _new, ...activity} = event
    event = activity
    const bytes = encodedSize(event)
    if (bytes > this.maxBytes) {
      this.droppedCount++
      return false
    }
    while (this.events.length > 0
      && (this.events.length >= this.maxEntries || this.totalBytes + bytes > this.maxBytes)) {
      const oldest = this.events.shift()!
      this.totalBytes -= oldest.bytes
      this.droppedCount++
    }
    this.events.push({event, bytes})
    this.totalBytes += bytes
    return true
  }

  list(): HookEventV1[] {
    return this.events.map(item => item.event)
  }

  get dropped(): number {
    return this.droppedCount
  }

  clear(): void {
    this.events.length = 0
    this.totalBytes = 0
    this.droppedCount = 0
  }
}
