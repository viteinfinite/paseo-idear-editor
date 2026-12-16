export type SourceCoordinate = {line: number; column: number}
export type SelectionSourceLocation = {
  precision: "exact" | "block" | "unavailable"
  start: SourceCoordinate | null
  end: SourceCoordinate | null
  coordinateSystem: "one-based-unicode-codepoints-end-exclusive"
}
export type SelectionDocumentMetadata = {
  relativePath: string
  sourceLocation: SelectionSourceLocation
  sectionHeading: string | null
  snapshotState: "saved" | "unsaved"
  snapshotHash: string
}
export type SelectionAgent = {name: string; sessionId: string | number; identity?: string}
export type SelectionRequest = {
  agent: SelectionAgent
  selection: {text: string; from?: number; to?: number}
  message: string
  isCurrent?(): boolean
  document?: {identity: string; source?: string; version?: string | null; relativePath?: string; sourceLocation?: SelectionSourceLocation; sectionHeading?: string | null; persistedSource?(): string | null}
}
export type SelectionSnapshot = {
  range: Range
  text: string
  from?: number
  to?: number
  document?: SelectionRequest["document"]
  isCurrent(): boolean
}

export function sameSelectionAgent(left: SelectionAgent | null, right: SelectionAgent | null): boolean {
  return Boolean(left && right && left.sessionId === right.sessionId && left.name === right.name && left.identity === right.identity)
}
