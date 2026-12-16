import assert from "node:assert/strict"
import test from "node:test"
import {runtimeCapabilities, runtimeWorkspaceLabel, tauriInvoke, runtimePlatform} from "../src/runtime-mode.js"

test("a regular browser receives only browser debug capabilities", () => {
  assert.deepEqual(runtimeCapabilities({}), {
    mode: "browser-debug",
    nativeWorkspace: false,
    localDebugStorage: true,
  })
  assert.equal(tauriInvoke({}), undefined)
})

test("a callable Tauri IPC bridge enables native workspace capabilities", () => {
  const invoke = async () => undefined
  const runtimeWindow = {__TAURI__: {core: {invoke}}}
  assert.deepEqual(runtimeCapabilities(runtimeWindow), {
    mode: "tauri",
    nativeWorkspace: true,
    localDebugStorage: false,
  })
  assert.equal(tauriInvoke(runtimeWindow), invoke)
})

test("a malformed Tauri-shaped global fails closed as browser debug", () => {
  const runtimeWindow = {__TAURI__: {core: {invoke: "not callable"}}}
  assert.deepEqual(runtimeCapabilities(runtimeWindow as never), {
    mode: "browser-debug",
    nativeWorkspace: false,
    localDebugStorage: true,
  })
  assert.equal(tauriInvoke(runtimeWindow as never), undefined)
})

test("workspace copy reflects the runtime capability", () => {
  assert.equal(runtimeWorkspaceLabel(runtimeCapabilities({}), "Local workspace"), "Browser debug")
  const tauri = runtimeCapabilities({__TAURI__: {core: {invoke: async () => undefined}}})
  assert.equal(runtimeWorkspaceLabel(tauri, "Local workspace"), "Local workspace")
  assert.equal(runtimeWorkspaceLabel(tauri, "My repository"), "My repository")
})


test("native platform determines mobile defaults independently of screen size or user agent", async () => {
  for (const platform of ["android", "ios", "macos", "windows", "linux"]) {
    const runtime = {innerWidth: 390, navigator: {userAgent: "Android"}, __TAURI__: {core: {
      invoke: async (command: string) => { assert.equal(command, "runtime_platform"); return platform },
    }}}
    assert.equal(await runtimePlatform(runtime), ["android", "ios"].includes(platform) ? platform : "desktop")
  }
  assert.equal(await runtimePlatform({innerWidth: 390, navigator: {userAgent: "Android"}}), "browser-debug")
})

test("invalid native identity is reported instead of guessed", async () => {
  await assert.rejects(runtimePlatform({__TAURI__: {core: {invoke: async () => null}}}), /Invalid native/)
})
