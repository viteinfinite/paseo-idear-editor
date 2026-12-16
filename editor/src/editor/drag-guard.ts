/** A pointer drag that the guard can cancel. */
export interface CancellableDrag {
  cancel(): void
}

/**
 * One drag at a time across block handles and table row/column handles.
 * A drag claims the guard when it starts and releases it when it ends; a
 * second drag cannot start meanwhile. Escape (capture phase, so it never
 * reaches the editor's own Escape handling) and window blur cancel only the
 * active drag. Escape also notifies the owner surface after cancellation.
 */
export class DragGuard {
  private owner: CancellableDrag | null = null
  private readonly listeners = new AbortController()

  constructor(target: EventTarget, private readonly onEscape?: () => void) {
    const signal = this.listeners.signal
    target.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key !== "Escape" || !this.owner) return
      event.preventDefault()
      event.stopImmediatePropagation()
      this.owner.cancel()
      this.onEscape?.()
    }, {signal, capture: true})
    target.addEventListener("blur", () => this.owner?.cancel(), {signal})
  }

  get active(): CancellableDrag | null {
    return this.owner
  }

  /** True when `drag` may start (nothing else is active). */
  claim(drag: CancellableDrag): boolean {
    if (this.owner && this.owner !== drag) return false
    this.owner = drag
    return true
  }

  release(drag: CancellableDrag): void {
    if (this.owner === drag) this.owner = null
  }

  destroy(): void {
    this.listeners.abort()
    this.owner = null
  }
}
