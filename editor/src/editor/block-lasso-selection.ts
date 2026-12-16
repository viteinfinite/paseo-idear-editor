interface LassoCandidate {
  target: {id: string; actionable: boolean; selectable: boolean}
  firstLineContent: number
}

/** Return the contiguous sibling segment nearest the lasso origin. */
export function chooseLassoSegment<T extends LassoCandidate>(
  siblings: readonly T[], hitIds: ReadonlySet<string>, originY: number,
): T[] {
  const selectedIndexes = siblings.flatMap((sibling, index) => hitIds.has(sibling.target.id) ? [index] : [])
  if (!selectedIndexes.length) return []

  const runs: T[][] = []
  for (let index = selectedIndexes[0]; index <= selectedIndexes.at(-1)!; index++) {
    const sibling = siblings[index]
    const selected = hitIds.has(sibling.target.id)
    if (!sibling.target.actionable || !sibling.target.selectable) {
      if (runs.at(-1)?.length) runs.push([])
      continue
    }
    if (selected) {
      const run = runs.at(-1)
      if (run) run.push(sibling)
      else runs.push([sibling])
    } else if (runs.at(-1)?.length) {
      // Include intervening actionable siblings to keep the selected range contiguous.
      runs.at(-1)?.push(sibling)
    }
  }

  const nonemptyRuns = runs.filter(run => run.length > 0)
  if (!nonemptyRuns.length) return []
  return nonemptyRuns.reduce((nearest, run) => {
    const distance = Math.min(...run.map(candidate => Math.abs(candidate.firstLineContent - originY)))
    const nearestDistance = Math.min(...nearest.map(candidate => Math.abs(candidate.firstLineContent - originY)))
    return distance < nearestDistance ? run : nearest
  })
}
