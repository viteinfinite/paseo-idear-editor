// Native events and invoke results can arrive in either order. Keep recent local
// request identities so each mutation invalidates peers through one channel.
const localMutations = new Set<string>()
const MAX_RECENT_MUTATIONS = 512

export function identifyDatabaseMutation(): string {
  const id = crypto.randomUUID()
  localMutations.add(id)
  if (localMutations.size > MAX_RECENT_MUTATIONS) localMutations.delete(localMutations.values().next().value!)
  return id
}

export function isLocalDatabaseMutation(id: unknown): boolean {
  return typeof id === "string" && localMutations.has(id)
}
