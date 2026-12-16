/**
 * Drop geometry for row and column drags. `edges` are the row tops (or column
 * lefts) followed by the last bottom (or right), so boundary `b` sits before
 * item `b`. Edge auto-scroll uses block-drag's `edgeScrollSpeed`.
 */

/** The boundary nearest to `coord`. */
export function nearestBoundary(edges: readonly number[], coord: number): number {
  let best = 0
  for (let index = 1; index < edges.length; index += 1) {
    if (Math.abs(edges[index] - coord) < Math.abs(edges[best] - coord)) best = index
  }
  return best
}

/** Index of the item whose span contains `coord`, given ascending item starts; clamped. */
export function spanAt(starts: readonly number[], coord: number): number {
  let index = 0
  for (let candidate = 1; candidate < starts.length; candidate += 1) if (starts[candidate] <= coord) index = candidate
  return index
}

/** Index the dragged item ends up at when dropped on `boundary`, or null for a no-op. */
export function dropIndex(from: number, boundary: number): number | null {
  const to = boundary > from ? boundary - 1 : boundary
  return to === from ? null : to
}

/** The header row is pinned: it never moves and nothing drops above it. */
export function rowDropIndex(from: number, boundary: number): number | null {
  return from === 0 || boundary === 0 ? null : dropIndex(from, boundary)
}
