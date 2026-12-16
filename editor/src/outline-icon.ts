const SVG_NAMESPACE = "http://www.w3.org/2000/svg"

export type OutlineIconElement = readonly [
  name: "circle" | "ellipse" | "line" | "path" | "polyline" | "rect",
  attributes: Readonly<Record<string, string>>,
]

export function createOutlineIcon(elements: readonly OutlineIconElement[], className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, "svg")
  svg.classList.add(className)
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.75")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("focusable", "false")

  for (const [elementName, attributes] of elements) {
    const element = document.createElementNS(SVG_NAMESPACE, elementName)
    for (const [attribute, value] of Object.entries(attributes)) element.setAttribute(attribute, value)
    svg.append(element)
  }
  return svg
}
