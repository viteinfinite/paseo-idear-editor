import assert from "node:assert/strict"
import {test} from "node:test"
import {NativeActionMenu, SidebarNativeMenu} from "../src/workspace/sidebar-native-menu.js"

type Items = {id: string; enabled: boolean}[]
function mockMenu(popup: () => Promise<void> = async () => {}) {
  let handler: (event: {payload: string}) => void = () => {}
  let unlistened = 0
  Object.defineProperty(globalThis, "navigator", {configurable: true, value: {platform: "MacIntel"}})
  const menus: {items: Items; closed: number; popped: number}[] = []
  Object.defineProperty(globalThis, "window", {configurable: true, value: {
    __TAURI__: {
      event: {listen: async (_: string, callback: typeof handler) => {handler = callback; return () => {unlistened++}}},
      window: {getCurrentWindow: () => ({label: "editor-test"})},
      menu: {Menu: {new: async ({items}: {items: Items}) => {
        const state = {items, closed: 0, popped: 0}
        menus.push(state)
        return {popup: async () => {state.popped++; await popup()}, close: async () => {state.closed++}}
      }}},
    },
  }})
  return {menus, select: (id: string) => handler({payload: id}), unlistened: () => unlistened}
}

test("native popup retains selections and releases on replacement and dispose", async () => {
  const {menus, select, unlistened} = mockMenu()
  const errors: unknown[] = []
  const presenter = new SidebarNativeMenu(error => errors.push(error))
  let selected = 0
  const actions = [{label: "Reveal in Finder", run: () => {selected++}}]
  assert.equal(await presenter.show(actions, () => true), true)
  assert.equal(menus[0]!.popped, 1)
  assert.equal(menus[0]!.closed, 0)
  assert.equal(await presenter.show(actions, () => true), true)
  assert.equal(menus[0]!.closed, 1)
  select(menus[0]!.items[0]!.id)
  await Promise.resolve()
  assert.equal(selected, 0)
  select(menus[1]!.items[0]!.id)
  await Promise.resolve()
  assert.equal(selected, 1)
  assert.equal(menus[1]!.closed, 1)
  await presenter.show(actions, () => true)
  presenter.dispose()
  select(menus[2]!.items[0]!.id)
  await Promise.resolve()
  assert.equal(selected, 1)
  assert.equal(menus[2]!.closed, 1)
  assert.equal(unlistened(), 1)
  assert.deepEqual(errors, [])
})

test("native popup suppresses stale context and disabled actions", async () => {
  const {menus, select} = mockMenu()
  const presenter = new SidebarNativeMenu(error => assert.fail(String(error)))
  let current = true
  let selected = 0
  await presenter.show([{label: "Reveal", run: () => {selected++}}], () => current)
  current = false
  select(menus[0]!.items[0]!.id)
  await Promise.resolve()
  assert.equal(selected, 0)
  current = true
  await presenter.show([{label: "Reveal", disabled: true, run: () => {selected++}}], () => current)
  assert.equal(menus[1]!.items[0]!.enabled, false)
  select(menus[1]!.items[0]!.id)
  await Promise.resolve()
  assert.equal(selected, 0)
  presenter.dispose()
})

test("browser falls back and pending creation is released after disposal", async () => {
  Object.defineProperty(globalThis, "window", {configurable: true, value: {}})
  const presenter = new SidebarNativeMenu(error => assert.fail(String(error)))
  assert.equal(await presenter.show([], () => true), false)
  let complete!: (menu: {popup(): Promise<void>; close(): Promise<void>}) => void
  let closed = 0
  let popped = 0
  Object.defineProperty(globalThis, "window", {configurable: true, value: {__TAURI__: {
    event: {listen: async () => () => {}},
    window: {getCurrentWindow: () => ({label: "main"})},
    menu: {Menu: {new: () => new Promise(resolve => {complete = resolve})}},
  }}})
  const pending = presenter.show([], () => true)
  await new Promise(resolve => setImmediate(resolve))
  presenter.dispose()
  complete({popup: async () => {popped++}, close: async () => {closed++}})
  assert.equal(await pending, true)
  assert.equal(popped, 0)
  assert.equal(closed, 1)
})

test("non-macOS falls back and a late listener is released after disposal", async () => {
  const {menus} = mockMenu()
  Object.defineProperty(globalThis, "navigator", {configurable: true, value: {platform: "Linux"}})
  const presenter = new SidebarNativeMenu(error => assert.fail(String(error)))
  assert.equal(await presenter.show([], () => true), false)
  assert.equal(menus.length, 0)
  Object.defineProperty(globalThis, "navigator", {configurable: true, value: {platform: "MacIntel"}})
  let finishListen!: (unlisten: () => void) => void
  let unlistened = 0
  Object.defineProperty(globalThis, "window", {configurable: true, value: {__TAURI__: {
    event: {listen: () => new Promise(resolve => {finishListen = resolve})},
    window: {getCurrentWindow: () => ({label: "main"})},
    menu: {Menu: {new: () => assert.fail("Disposed owner must not create a menu")}},
  }}})
  const pending = presenter.show([], () => true)
  presenter.dispose()
  finishListen(() => {unlistened++})
  assert.equal(await pending, true)
  assert.equal(unlistened, 1)
})


test("native menu cancellation resumes refresh while late selections remain valid", async () => {
  let dismiss!: () => void
  const {menus, select} = mockMenu(() => new Promise(resolve => {dismiss = resolve}))
  const presenter = new SidebarNativeMenu(error => assert.fail(String(error)))
  let selected = 0
  const pending = presenter.show([{label: "Reveal", run: () => {selected++}}], () => true)
  assert.equal(presenter.isShowing(), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(presenter.isShowing(), true)
  dismiss()
  await pending
  assert.equal(presenter.isShowing(), false)
  assert.equal(selected, 0)
  select(menus[0]!.items[0]!.id)
  await Promise.resolve()
  assert.equal(selected, 1)
  presenter.dispose()
})


test("captured native actions survive cancellation completion without HTML menu state", async () => {
  const {menus, select, unlistened} = mockMenu()
  const presenter = new NativeActionMenu()
  let selected = 0
  let fallback = 0
  assert.equal(presenter.show([{label: "Close tab", run: () => {selected++}}], () => true, () => {fallback++}), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(selected, 0)
  assert.equal(fallback, 0)
  select(menus[0]!.items[0]!.id)
  await Promise.resolve()
  assert.equal(selected, 1)
  presenter.dispose()
  assert.equal(unlistened(), 1)
})

test("native action presenter restores HTML fallback on failure only for current context", async () => {
  mockMenu(() => Promise.reject(new Error("popup failed")))
  const errors = console.error
  console.error = () => {}
  const presenter = new NativeActionMenu()
  let fallback = 0
  try {
    presenter.show([{label: "Close tab", run() {}}], () => true, () => {fallback++})
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fallback, 1)
    presenter.show([{label: "Close tab", run() {}}], () => true, () => {fallback++})
    presenter.dismiss()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fallback, 1)
  } finally { presenter.dispose(); console.error = errors }
})
