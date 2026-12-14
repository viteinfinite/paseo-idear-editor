// Bundle Idear into an isolated HtmlFrame. Paseo compiles the client and daemon
// entries itself, and provides React, React Native, Zod, and the plugin SDK.
import {mkdir, writeFile} from "node:fs/promises"
import {createRequire} from "node:module"
import {fileURLToPath, pathToFileURL} from "node:url"
import path from "node:path"

const extension = fileURLToPath(new URL("../", import.meta.url))
const editor = process.env.IDEAR_EDITOR_PATH
  ?? path.resolve(extension, "../../experiments/markdown-editor")
const requireEditor = createRequire(path.join(editor, "package.json"))
const {build} = await import(pathToFileURL(requireEditor.resolve("vite")))
const editorSource = process.env.IDEAR_EDITOR_PATH
  ?? path.resolve(extension, "../../experiments/markdown-editor")
const bundle = await build({
  resolve: {
    alias: {
      "idear-editor-src": editorSource,
    },
  },
  configFile: false, root: editor, publicDir: false,
  build: {
    write: false, minify: true, target: "es2022",
    lib: {entry: path.join(extension, "frame/main.ts"), formats: ["iife"], name: "IdearFrame"},
  },
})
const outputs = bundle.flatMap(result => result.output)
const scripts = outputs.filter(file => file.type === "chunk")
const styles = outputs.filter(file => file.type === "asset" && file.fileName.endsWith(".css"))
if (scripts.length !== 1 || styles.length !== 1 || outputs.length !== 2) {
  throw new Error("The editor must build into one self-contained script and stylesheet")
}
const css = styles[0].source.toString().replace(/<\/style/gi, "<\\/style")
const script = scripts[0].code.replace(/<\/script/gi, "<\\/script")
const html = '<style>' + css + '</style><div id="editor"></div><script>' + script + '</script>'
const directory = path.join(extension, "client/build")
await mkdir(directory, {recursive: true})
await writeFile(path.join(directory, "editor-html.ts"), "export const editorHtml = " + JSON.stringify(html) + "\n")
