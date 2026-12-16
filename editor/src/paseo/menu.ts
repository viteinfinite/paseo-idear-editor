/** Popover anchored under the header's overflow button. Selecting an action,
    Escape and outside pointers close it; closing returns focus to the button. */
export function mountOverflowMenu(button: HTMLButtonElement, menu: HTMLElement) {
  function setOpen(open: boolean, restoreFocus = true) {
    if (open === !menu.hidden) return
    menu.hidden = !open
    button.setAttribute("aria-expanded", String(open))
    if (open) menu.querySelector<HTMLElement>(":is(select, button):not(:disabled):not([hidden])")?.focus()
    else if (restoreFocus && menu.contains(document.activeElement)) button.focus()
  }
  menu.id ||= "paseo-menu"
  button.setAttribute("aria-controls", menu.id)
  button.setAttribute("aria-haspopup", "dialog")
  button.setAttribute("aria-expanded", "false")
  menu.hidden = true
  button.onclick = () => setOpen(menu.hidden)
  menu.onkeydown = event => {
    if (event.key !== "Escape") return
    event.stopPropagation()
    setOpen(false)
  }
  // Buttons act immediately; the picker acts through its own change handler.
  // Actions that move focus themselves keep it; otherwise focus returns to ⋯
  // instead of falling to <body> when the menu hides.
  menu.addEventListener("click", event => {
    if (!(event.target as Element).closest("button")) return
    setOpen(false, false)
    if (menu.contains(document.activeElement) || document.activeElement === document.body) button.focus()
  })
  menu.addEventListener("focusout", event => {
    const next = event.relatedTarget as Node | null
    if (next && !menu.contains(next) && next !== button) setOpen(false, false)
  })
  menu.addEventListener("change", () => setOpen(false, false))
  const outside = (event: PointerEvent) => {
    const target = event.target as Node
    if (!menu.contains(target) && !button.contains(target)) setOpen(false, false)
  }
  // Pointers in the Paseo host never reach this frame; the frame loses focus instead.
  const blur = () => setOpen(false, false)
  document.addEventListener("pointerdown", outside)
  window.addEventListener("blur", blur)
  return {
    close: () => setOpen(false),
    destroy: () => {
      document.removeEventListener("pointerdown", outside)
      window.removeEventListener("blur", blur)
    },
  }
}
