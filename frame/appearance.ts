// HtmlFrame has its own document, so native controls and editor content need the
// panel's palette even when the OS appearance differs from Paseo's theme.
const tokens = {
  surface0: "background", surface1: "surface", surface2: "control",
  foreground: "foreground", foregroundMuted: "muted", border: "border",
  accent: "accent", accentForeground: "accent-foreground",
  statusSuccess: "success", statusWarning: "warning", statusDanger: "danger",
} as const

function brightness(context: CanvasRenderingContext2D, color: string) {
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function applyAppearance(colors: unknown, compact: boolean) {
  if (!colors || typeof colors !== "object") return
  const root = document.documentElement
  const palette = colors as Record<string, unknown>
  const properties = Object.entries(tokens)
  if (!properties.every(([key]) => typeof palette[key] === "string" && CSS.supports("color", palette[key] as string))) return
  for (const [key, token] of properties) root.style.setProperty("--paseo-" + token, palette[key] as string)
  root.toggleAttribute("data-paseo-compact", compact)
  const context = document.createElement("canvas").getContext("2d", {willReadFrequently: true})
  if (!context) return
  const dark = brightness(context, palette.surface0 as string) < brightness(context, palette.foreground as string)
  root.toggleAttribute("data-paseo-dark", dark)
  root.style.colorScheme = dark ? "dark" : "light"
}
