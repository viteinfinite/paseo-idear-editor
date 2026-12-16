/** Resolved editor preferences; independent of native APIs and document formatting. */
export interface EditorSettings {
  interaction: EditorInteraction
}

export interface EditorInteraction {
  blockHandles: "on-hover" | "on-focus"
}

export function defaultEditorSettings(mobile: boolean = false): EditorSettings {
  return {interaction: {blockHandles: mobile ? "on-focus" : "on-hover"}}
}
