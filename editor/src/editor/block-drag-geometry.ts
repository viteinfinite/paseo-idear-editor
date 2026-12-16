import type {BlockDestination, BlockTarget} from "./block-actions.js"

export interface BlockMeasurement {
  top: number
  bottom: number
  left: number
}
/** A null destination is the source's own slot: dropping there leaves the document unchanged. */
export interface DropBoundary {
  destination: BlockDestination | null
  edgeId: string
  edge: "top" | "bottom"
  laneId: string | null
}
export interface DropLane {destination: BlockDestination | null; left: number}
export interface DropRow {y: number; lanes: DropLane[]}
export interface DropIntent extends DropLane {y: number}
export type SingleBlockMoveValidator = (id: string, destination: BlockDestination) => boolean
export type GroupBlockMoveValidator = (ids: readonly string[], destination: BlockDestination) => boolean

/** Validate once per source/revision, never by rebuilding the document each frame. */
export function dropBoundaries(targets: readonly BlockTarget[], sourceId: string,
  canMove: SingleBlockMoveValidator): DropBoundary[]
export function dropBoundaries(targets: readonly BlockTarget[], sourceIds: readonly string[],
  canMove: GroupBlockMoveValidator): DropBoundary[]
export function dropBoundaries(targets: readonly BlockTarget[], sourceInput: string | readonly string[],
  canMove: SingleBlockMoveValidator | GroupBlockMoveValidator): DropBoundary[] {
  const result: DropBoundary[] = []
  const children = new Map<string, BlockTarget[]>()
  for (const target of targets) {
    const siblings = children.get(target.parentId) ?? []
    siblings.push(target)
    children.set(target.parentId, siblings)
  }
  const groupCall = typeof sourceInput !== "string"
  const sourceIds = groupCall ? [...sourceInput] : [sourceInput]
  if (!sourceIds.length || new Set(sourceIds).size !== sourceIds.length) return result
  const sources = sourceIds.map(id => targets.find(target => target.id === id && target.actionable))
  if (sources.some(target => !target)) return result
  const sourceGroup = sources as BlockTarget[]
  const source = sourceGroup[0]
  if (sourceGroup.some(target => target.parentId !== source.parentId)) return result
  const sourceSiblings = children.get(source.parentId) ?? []
  const sourceIndexes = sourceGroup.map(target => sourceSiblings.indexOf(target))
  if (sourceIndexes.some(index => index < 0)
    || sourceIndexes.some((index, offset) => offset > 0 && index !== sourceIndexes[offset - 1] + 1)) return result
  const validate = (destination: BlockDestination): boolean => groupCall
    ? (canMove as GroupBlockMoveValidator)(sourceIds, destination)
    : (canMove as SingleBlockMoveValidator)(sourceIds[0], destination)
  const validity = new Map<string, boolean>()
  // No-op destinations are invalid moves, so without these the nearest other slot
  // would win the moment the handle is pressed.
  const stayLane = source.parentId === "document" ? null : sourceSiblings[0]?.id ?? null
  result.push({destination: null, edgeId: source.id, edge: "top", laneId: stayLane})
  result.push({destination: null, edgeId: sourceGroup[sourceGroup.length - 1].id, edge: "bottom", laneId: stayLane})
  const add = (parentId: string, beforeId: string | null, edge: "top" | "bottom", node: BlockTarget) => {
    const destination = {parentId, beforeId}
    const key = JSON.stringify(destination)
    if (!validity.has(key)) validity.set(key, validate(destination))
    if (!validity.get(key)) return
    result.push({destination, edgeId: node.id, edge,
      laneId: parentId === "document" ? null : children.get(parentId)?.[0]?.id ?? null})
  }
  for (const [parentId, siblings] of children) {
    if (parentId !== "document" && (sourceGroup.some(target => target.kind !== "item")
      || !targets.some(t => t.id === parentId && t.kind === "list"))) continue
    add(parentId, siblings[0].id, "top", siblings[0])
    siblings.forEach((node, index) => add(parentId, siblings[index + 1]?.id ?? null, "bottom", node))
  }
  return result
}

export function measureDropRows(boundaries: readonly DropBoundary[], measurements: ReadonlyMap<string, BlockMeasurement>,
  documentLeft: number): DropRow[] {
  const rows = new Map<number, DropRow>()
  for (const boundary of boundaries) {
    const edge = measurements.get(boundary.edgeId)
    const lane = boundary.laneId === null ? {left: documentLeft} : measurements.get(boundary.laneId)
    if (!edge || !lane) continue
    const y = edge[boundary.edge]
    const row = rows.get(y) ?? {y, lanes: []}
    if (!row.lanes.some(candidate => candidate.destination?.parentId === boundary.destination?.parentId
      && candidate.destination?.beforeId === boundary.destination?.beforeId)) {
      row.lanes.push({destination: boundary.destination, left: lane.left})
    }
    rows.set(y, row)
  }
  return [...rows.values()].sort((a, b) => a.y - b.y)
    .map(row => ({...row, lanes: row.lanes.sort((a, b) => a.left - b.left)}))
}

/** Full-width Y selection comes before absolute indentation X selection. */
export function selectDropIntent(rows: readonly DropRow[], x: number, y: number): DropIntent | null {
  let row: DropRow | undefined
  for (const candidate of rows) {
    if (!candidate.lanes.length) continue
    if (!row || Math.abs(candidate.y - y) < Math.abs(row.y - y)
      || (Math.abs(candidate.y - y) === Math.abs(row.y - y) && candidate.y < row.y)) row = candidate
  }
  if (!row) return null
  const lanes = [...row.lanes].sort((a, b) => a.left - b.left)
  const lane = lanes.filter(candidate => candidate.left <= x).at(-1) ?? lanes[0]
  return {...lane, y: row.y}
}

export function edgeScrollSpeed(y: number, top: number, bottom: number): number {
  if (y < top || y > bottom || bottom <= top) return 0
  const edge = Math.min(80, (bottom - top) / 3)
  const above = Math.max(0, 1 - (y - top) / edge)
  const below = Math.max(0, 1 - (bottom - y) / edge)
  return 540 * (below * below - above * above)
}

/** A focused mobile grip fits the single 20px margin without covering document text. */
export function blockHandleSize(focused: boolean): number {
  return focused ? 20 : 24
}

/** Horizontal inset of the icon, matching the corresponding browser.css rule. */
export function blockHandleIconInset(focused: boolean): number {
  return focused ? 2 : 4
}

export function blockHandleHeight(focused: boolean): number {
  return focused ? 44 : 24
}

/** Matches `.rich-list` indentation. Root items share the document's rail. */
export const BLOCK_HANDLE_INDENT = 32
export const BLOCK_HANDLE_GAP = 4

/** Right edge shared by all peers, independent of their node view's inner layout. */
export function blockHandleRail(contentLeft: number, nestedListDepth: number): number {
  return contentLeft + Math.max(0, nestedListDepth) * BLOCK_HANDLE_INDENT - BLOCK_HANDLE_GAP
}


/** Preserve the glyph's first-line center while keeping nearby controls tappable. */
export function blockHandleClearHeight(centerY: number, preferredHeight: number, left: number, right: number,
  controls: readonly {left: number; right: number; top: number; bottom: number}[]): number {
  let halfHeight = preferredHeight / 2
  for (const control of controls) {
    if (right <= control.left || left >= control.right) continue
    const distance = centerY < control.top ? control.top - centerY : centerY > control.bottom ? centerY - control.bottom : 0
    halfHeight = Math.min(halfHeight, Math.max(0, distance - BLOCK_HANDLE_GAP))
  }
  return halfHeight * 2
}
