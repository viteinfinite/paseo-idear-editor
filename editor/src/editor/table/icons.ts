import type {Align} from "../schema.js"

const svg = (body: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`
const stroke = (d: string) => svg(`<path d="${d}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`)

export const trashIcon = stroke("M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3")
export const plusIcon = stroke("M12 5v14M5 12h14")

/** Six dots; rotated for column grips so the dot rows follow the drag axis. */
export function gripIcon(axis: "row" | "col"): string {
  const dots = [6, 12, 18].flatMap((a) => [9, 15].map((b) => (axis === "row" ? [b, a] : [a, b])))
  return svg(dots.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.6" fill="currentColor"/>`).join(""))
}

export function alignIcon(align: Align): string {
  const lines: Record<string, string> = {
    none: "M5 7h14M5 12h14M5 17h14",
    left: "M5 7h14M5 12h9M5 17h11",
    center: "M5 7h14M8 12h8M6 17h12",
    right: "M5 7h14M10 12h9M8 17h11",
  }
  return stroke(lines[align ?? "none"])
}
