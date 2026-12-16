import {createOutlineIcon, type OutlineIconElement} from "./outline-icon.js"

export type ToolbarIconName = "warning" | "save" | "reload" | "find" | "more" | "block-type" | "bold" | "chevron-down" | "code" | "italic" | "link" | "redo" | "strikethrough" | "table" | "sidebar" | "terminal" | "undo" | "discussion"

const icons: Record<ToolbarIconName, readonly OutlineIconElement[]> = {
  warning: [["path", {d: "M12 3 2 21h20L12 3zM12 9v5M12 17v1"}]],
  save: [["path", {d: "M5 3h12l4 4v14H3V3zM7 3v6h10V3M7 21v-8h10v8"}]],
  reload: [["path", {d: "M20 7v5h-5M20 12a8 8 0 1 0-2 6"}]],
  find: [["circle", {cx: "10", cy: "10", r: "6"}], ["line", {x1: "15", y1: "15", x2: "21", y2: "21"}]],
  more: [["circle", {cx: "5", cy: "12", r: "1"}], ["circle", {cx: "12", cy: "12", r: "1"}], ["circle", {cx: "19", cy: "12", r: "1"}]],
  "block-type": [["line", {x1: "5", y1: "7", x2: "19", y2: "7"}], ["line", {x1: "5", y1: "12", x2: "16", y2: "12"}], ["line", {x1: "5", y1: "17", x2: "19", y2: "17"}]],
  bold: [["path", {d: "M7 4h6a4 4 0 0 1 0 8H7zM7 12h7a4 4 0 0 1 0 8H7z"}]],
  "chevron-down": [["polyline", {points: "6 9 12 15 18 9"}]],
  code: [["polyline", {points: "8 9 4 12 8 15"}], ["polyline", {points: "16 9 20 12 16 15"}], ["line", {x1: "14", y1: "5", x2: "10", y2: "19"}]],
  italic: [["line", {x1: "10", y1: "4", x2: "17", y2: "4"}], ["line", {x1: "7", y1: "20", x2: "14", y2: "20"}], ["line", {x1: "14", y1: "4", x2: "10", y2: "20"}]],
  link: [["path", {d: "M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1"}], ["path", {d: "M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"}]],
  redo: [["polyline", {points: "15 7 19 11 15 15"}], ["path", {d: "M19 11h-8a6 6 0 0 0-6 6"}]],
  strikethrough: [["path", {d: "M16 6.5A5 5 0 0 0 12 5c-2.2 0-4 1.2-4 3s1.7 2.5 4 3M5 12h14M8 17.5A5.3 5.3 0 0 0 12.5 19c2.2 0 4-1.2 4-3 0-.5-.1-.9-.4-1.2"}]],
  table: [["rect", {x: "4", y: "5", width: "16", height: "14", rx: "1.5"}], ["line", {x1: "4", y1: "10", x2: "20", y2: "10"}], ["line", {x1: "10", y1: "10", x2: "10", y2: "19"}], ["line", {x1: "15", y1: "10", x2: "15", y2: "19"}]],
  sidebar: [["rect", {x: "3", y: "4", width: "18", height: "16", rx: "2"}], ["line", {x1: "9", y1: "4", x2: "9", y2: "20"}]],
  terminal: [["rect", {x: "3", y: "4", width: "18", height: "16", rx: "2"}], ["polyline", {points: "7 9 10 12 7 15"}], ["line", {x1: "13", y1: "15", x2: "17", y2: "15"}]],
  undo: [["polyline", {points: "9 7 5 11 9 15"}], ["path", {d: "M5 11h8a6 6 0 0 1 6 6"}]],
  discussion: [["path", {d: "M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4 4v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"}]],
}

export function mountToolbarIcons(root: ParentNode = document): void {
  for (const placeholder of root.querySelectorAll<HTMLElement>("[data-toolbar-icon]")) {
    const name = placeholder.dataset["toolbarIcon"] as ToolbarIconName | undefined
    if (name && Object.hasOwn(icons, name)) placeholder.replaceWith(createOutlineIcon(icons[name], "toolbar-icon"))
  }
}
