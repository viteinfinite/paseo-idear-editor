import {blockBodyEnd} from "./style-profile.js"
import type {Node as ProseMirrorNode} from "prosemirror-model"
import type {SourceProjection} from "./parse.js"

export const PLUGIN_BODY_PATCH_META = "sourcePluginBodyPatch"

/**
 * An atomic plugin edit changes its identity but not its neighboring source gaps.
 * Alias the new node to its original spelling; retain old caches for exact undo.
 */
export function inheritPluginBodyProjection(sourceOf: SourceProjection, previous: ProseMirrorNode | null, updated: ProseMirrorNode | null): void {
  if (previous?.type.name !== "plugin_block" || updated?.type !== previous.type) return
  const original = sourceOf.get(previous)
  if (!original) return
  const originals = sourceOf.originalNodes ??= new WeakMap()
  originals.set(updated, originals.get(previous) ?? previous)
  const raw = updated.attrs.raw as string
  sourceOf.set(updated, {...original, body: raw.slice(0, blockBodyEnd(raw, raw.length))})
}
