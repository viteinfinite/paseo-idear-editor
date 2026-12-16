import assert from "node:assert/strict"
import test from "node:test"
import {undo, history} from "prosemirror-history"
import {EditorState, TextSelection} from "prosemirror-state"
import {activeBlockType, linkTarget, markActive, setBlockTypeCommand, splitListItemCommand, toggleInlineMark, validateLinkHref} from "../src/editor/commands.js"
import {parseMarkdown} from "../src/editor/parse.js"
import {schema} from "../src/editor/schema.js"
import {serialize} from "../src/editor/serialize.js"

function stateOf(source: string, from: number, to = from, withHistory = false): EditorState {
  const parsed = parseMarkdown(source)
  return EditorState.create({
    schema,
    doc: parsed.doc,
    selection: TextSelection.create(parsed.doc, from, to),
    plugins: withHistory ? [history()] : [],
  })
}

test("inline marks apply to mixed selections and unwrap wholly marked selections", () => {
  let state = stateOf("**one** two\n", 1, 8)
  const command = toggleInlineMark(schema.marks.strong, {marker: "**"})

  assert.equal(markActive(state, schema.marks.strong), false)
  assert.equal(command(state, (transaction) => { state = state.apply(transaction) }), true)
  assert.equal(markActive(state, schema.marks.strong), true)
  assert.equal(command(state, (transaction) => { state = state.apply(transaction) }), true)
  assert.equal(state.doc.rangeHasMark(1, 8, schema.marks.strong), false)
})

test("formatting is one undoable ProseMirror history event", () => {
  let state = stateOf("Alpha beta\n", 1, 6, true)
  const command = toggleInlineMark(schema.marks.em, {marker: "_"})
  command(state, (transaction) => { state = state.apply(transaction) })
  assert.equal(markActive(state, schema.marks.em), true)

  assert.equal(undo(state, (transaction) => { state = state.apply(transaction) }), true)
  assert.equal(state.doc.rangeHasMark(1, 6, schema.marks.em), false)
})

test("link target expands a caret to the existing link and preserves its attributes", () => {
  const state = stateOf("See [linked words](https://example.com \"Title\") now.\n", 8)
  const target = linkTarget(state)

  assert.equal(state.doc.textBetween(target.from, target.to), "linked words")
  assert.equal(target.mark?.attrs.href, "https://example.com")
  assert.equal(target.mark?.attrs.title, "Title")
})

test("a selection spanning linked and unlinked text is a new link target", () => {
  const state = stateOf("[linked](https://example.com) plain\n", 1, 13)
  const target = linkTarget(state)

  assert.equal(target.mark, null)
  assert.equal(target.from, 1)
  assert.equal(target.to, 13)
})

test("link URL validation retains the established safe scheme policy", () => {
  for (const href of ["https://example.com/a)", "http://example.com", "mailto:a@example.com", "/notes/1", "#part"]) {
    assert.equal(validateLinkHref(`  ${href}  `), href)
  }
  for (const href of ["", "javascript:alert(1)", "data:text/html,test", "relative/path"]) {
    assert.throws(() => validateLinkHref(href))
  }
})

test("link edits regenerate only the selected block and escape destinations once", () => {
  const source = "Keep __this__ untouched.\n\nEdit [this](https://old.example \"Title\").\n"
  const parsed = parseMarkdown(source)
  let state = EditorState.create({schema, doc: parsed.doc, selection: TextSelection.create(parsed.doc, 30)})
  const target = linkTarget(state)
  const mark = schema.marks.link.create({href: "https://new.example/a)", title: target.mark?.attrs.title})
  state = state.apply(state.tr.removeMark(target.from, target.to, schema.marks.link).addMark(target.from, target.to, mark))

  const written = serialize(state.doc, parsed.sourceOf, parsed.profile)
  assert.deepEqual(written.dirty, [1])
  assert.equal(written.source, "Keep __this__ untouched.\n\nEdit [this](https://new.example/a\\) \"Title\").\n")
})

test("paragraphs and headings convert to each list kind as one undoable change", () => {
  for (const [kind, expected] of [
    ["bullet-list", "* Alpha\n* Beta\n"],
    ["numbered-list", "1) Alpha\n2) Beta\n"],
    ["checklist", "* [ ] Alpha\n* [ ] Beta\n"],
  ] as const) {
    const parsed = parseMarkdown("Alpha\n\n## Beta\n\n* profile\n\n1) profile\n")
    let state = EditorState.create({
      schema,
      doc: parsed.doc,
      selection: TextSelection.create(parsed.doc, 1, parsed.doc.child(0).nodeSize + parsed.doc.child(1).nodeSize - 1),
      plugins: [history()],
    })
    assert.equal(setBlockTypeCommand(kind, parsed.profile)(state, (tr) => { state = state.apply(tr) }), true)
    assert.equal(activeBlockType(state), kind)
    assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source.startsWith(expected), true)
    assert.equal(undo(state, (tr) => { state = state.apply(tr) }), true)
    assert.equal(state.doc.child(0).type.name, "paragraph")
    assert.equal(state.doc.child(1).type.name, "heading")
  }
})

test("list conversion preserves an existing marker and switches task state explicitly", () => {
  const parsed = parseMarkdown("+ [x] done\n+ [ ] next\n")
  let state = EditorState.create({schema, doc: parsed.doc, selection: TextSelection.create(parsed.doc, 3, 15)})
  assert.equal(activeBlockType(state), "checklist")

  setBlockTypeCommand("bullet-list", parsed.profile)(state, (tr) => { state = state.apply(tr) })
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, "+ done\n+ next\n")
  assert.equal(activeBlockType(state), "bullet-list")

  setBlockTypeCommand("numbered-list", parsed.profile)(state, (tr) => { state = state.apply(tr) })
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, "1. done\n2. next\n")
  assert.equal(activeBlockType(state), "numbered-list")
})

test("selecting Checklist preserves checked items and initializes plain items", () => {
  const parsed = parseMarkdown("- [x] done\n- plain\n")
  let state = EditorState.create({schema, doc: parsed.doc, selection: TextSelection.create(parsed.doc, 3, 12)})
  setBlockTypeCommand("checklist", parsed.profile)(state, (tr) => { state = state.apply(tr) })
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, "- [x] done\n- [ ] plain\n")
})

test("mixed list task state has no misleading active dropdown value", () => {
  const parsed = parseMarkdown("- plain\n- [ ] task\n")
  const state = EditorState.create({schema, doc: parsed.doc, selection: TextSelection.create(parsed.doc, 3, 12)})
  assert.equal(activeBlockType(state), null)
})

test("Enter continues a checklist unchecked and exits an empty item", () => {
  const parsed = parseMarkdown("- [x] done\n")
  let state = EditorState.create({schema, doc: parsed.doc, selection: TextSelection.create(parsed.doc, 7), plugins: [history()]})
  splitListItemCommand(schema.nodes.list_item)(state, (tr) => { state = state.apply(tr) })
  assert.equal(state.doc.child(0).childCount, 2)
  assert.equal(state.doc.child(0).child(1).attrs.task, false)
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, "- [x] done\n- [ ] \n")

  splitListItemCommand(schema.nodes.list_item)(state, (tr) => { state = state.apply(tr) })
  assert.equal(state.doc.childCount, 2)
  assert.equal(state.doc.child(1).type.name, "paragraph")
})

/** Position inside the first cell whose text is `text`. */
function cellTextPos(source: string, text: string): number {
  let found = -1
  parseMarkdown(source).doc.descendants((node, pos) => {
    if (found < 0 && node.type.spec.tableRole && node.textContent === text && node.isTextblock) found = pos + 1
    return found < 0
  })
  assert.ok(found >= 0, `no cell ${text}`)
  return found
}

test("block types refuse selections that touch a table cell", () => {
  const defaults = {bullet: "-", orderedDelimiter: "."}
  const types = ["paragraph", "h1", "h2", "h3", "bullet-list", "numbered-list", "checklist"] as const
  const top = "p\n\n| a | b |\n| - | - |\n| 1 | 2 |\n"
  const listed = "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n"
  const cases = [
    stateOf(top, cellTextPos(top, "1")),
    stateOf(top, 1, cellTextPos(top, "a")), // from the paragraph into the table
    stateOf(listed, cellTextPos(listed, "a")), // a list type would retype the list around the table
  ]
  for (const state of cases) {
    for (const type of types) assert.equal(setBlockTypeCommand(type, defaults)(state), false, type)
  }
  assert.equal(setBlockTypeCommand("h1", defaults)(stateOf(top, 1)), true)
})

test("inline marks and links apply inside table cells", () => {
  const source = "| a | bold |\n| - | - |\n| 1 | 2 |\n"
  const parsed = parseMarkdown(source)
  const from = cellTextPos(source, "bold")
  let state = stateOf(source, from, from + 4)
  toggleInlineMark(schema.marks.strong, {marker: "**"})(state, (tr) => { state = state.apply(tr) })
  const link = schema.marks.link.create({href: validateLinkHref("https://example.com")})
  state = state.apply(state.tr.addMark(from, from + 4, link))
  assert.equal(serialize(state.doc, parsed.sourceOf, parsed.profile).source, "| a | [**bold**](https://example.com) |\n| - | - |\n| 1 | 2 |\n")
})

test("parsed HTML links keep a source href only when the link policy renders it", () => {
  const rule = (schema.marks.link.spec.parseDOM ?? [])[0] as {getAttrs: (dom: HTMLElement) => unknown}
  const anchor = (attributes: Record<string, string>) => rule.getAttrs({getAttribute: (name: string) => attributes[name] ?? null} as HTMLElement)
  assert.deepEqual(anchor({href: "https://a.test/x", "data-md-href": "b.md#s"}), {href: "b.md#s", title: null})
  assert.equal(anchor({href: "#", "data-md-href": "javascript:alert(1)"}), false)
  assert.equal(anchor({href: "https://a.test", "data-md-href": "java&#x73;cript:alert(1)"}), false)
  assert.equal(anchor({href: "javascript:alert(1)"}), false)
  assert.deepEqual(anchor({href: "https://a.test", title: "t"}), {href: "https://a.test", title: "t"})
})

const ATTACK = "<img src=x onerror=alert(1)>"

test("pasted link titles and hrefs land on one line", () => {
  const rule = (schema.marks.link.spec.parseDOM ?? [])[0] as {getAttrs: (dom: HTMLElement) => unknown}
  const anchor = (attributes: Record<string, string>) => rule.getAttrs({getAttribute: (name: string) => attributes[name] ?? null} as HTMLElement)
  assert.deepEqual(anchor({href: "https://a.test", title: `t\n\n${ATTACK}`}), {href: "https://a.test", title: `t ${ATTACK}`})
  assert.deepEqual(anchor({href: "https://a.test", title: " \n "}), {href: "https://a.test", title: null})
  assert.deepEqual(anchor({href: `https://a.test/\n\n${ATTACK}`}), {href: "https://a.test/%3Cimg%20src=x%20onerror=alert(1)%3E", title: null})
})

test("link titles and destinations never write a line break or raw HTML", () => {
  for (const source of ["Lead [x](https://a.test) end\n", "| a |\n| - |\n| [x](https://a.test) |\n"]) {
    const parsed = parseMarkdown(source)
    let found = -1
    parsed.doc.descendants((node, pos) => { if (found < 0 && node.text === "x") found = pos; return found < 0 })
    const link = schema.marks.link.create({href: `https://a.test/\n\n${ATTACK}`, title: `t\n\n${ATTACK}`})
    const state = EditorState.create({schema, doc: parsed.doc})
    const doc = state.apply(state.tr.addMark(found, found + 1, link)).doc
    const written = serialize(doc, parsed.sourceOf, parsed.profile).source
    assert.equal(written.split("\n").length, source.split("\n").length, written)
    assert.match(written, /\[x\]\(https:\/\/a\.test\/%3Cimg%20src=x%20onerror=alert\(1\)%3E "t <img src=x onerror=alert\(1\)>"\)/u)
    const reparsed = parseMarkdown(written).doc
    let verbatim = false
    reparsed.descendants((node) => { if (node.type.name === "inline_verbatim" || node.type.name === "source_atom") verbatim = true })
    assert.equal(verbatim, false, written)
  }
})

/** Edits the text after the link in `source`, then returns the written source and its links' hrefs. */
function editBesideLink(source: string, href?: string): {written: string; hrefs: string[]} {
  const parsed = parseMarkdown(source)
  let state = EditorState.create({schema, doc: parsed.doc})
  let target = -1
  state.doc.descendants((node, pos) => { if (target < 0 && node.text?.includes("x")) target = pos + node.text.indexOf("x"); return target < 0 })
  if (href !== undefined) state = state.apply(state.tr.addMark(target, target + 1, schema.marks.link.create({href})))
  state = state.apply(state.tr.insertText("!", target + 1))
  const written = serialize(state.doc, parsed.sourceOf, parsed.profile).source
  const hrefs: string[] = []
  parseMarkdown(written).doc.descendants((node) => {
    node.marks.forEach((mark) => { if (mark.type === schema.marks.link && !hrefs.includes(mark.attrs.href)) hrefs.push(mark.attrs.href) })
  })
  return {written, hrefs}
}

test("balanced parentheses in a destination keep their bytes, in a paragraph and a cell", () => {
  for (const href of ["https://en.wikipedia.org/wiki/Foo_(bar)", "a(b(c)d)e", "a\\(b", "a\\)b"]) {
    for (const [source, expected] of [
      [`Lead [x](${href}) end\n`, `Lead [x](${href})! end\n`],
      [`| a |\n| - |\n| [x](${href}) end |\n`, `| a |\n| - |\n| [x](${href})! end |\n`],
    ]) {
      const {written, hrefs} = editBesideLink(source)
      assert.equal(written, expected)
      assert.deepEqual(hrefs, [href], written)
    }
  }
})

test("unbalanced parentheses in a destination are escaped", () => {
  const cases: Array<[string, string]> = [
    ["a)b", "a\\)b"], ["a(b", "a\\(b"], ["(a))b(", "(a)\\)b\\("], ["a\\)b)", "a\\)b\\)"],
    ["https://a.test/)<img src=x>", "https://a.test/\\)%3Cimg%20src=x%3E"],
  ]
  for (const [href, destination] of cases) {
    for (const source of ["Lead x end\n", "| a |\n| - |\n| x end |\n"]) {
      const {written, hrefs} = editBesideLink(source, href)
      assert.ok(written.includes(`[x](${destination})!`), written)
      assert.deepEqual(hrefs, [destination], written)
    }
  }
})

test("an angle-bracket destination with a space is written as it was parsed", () => {
  const source = "Lead [x](<a b.md> \"t\") end\n"
  const parsed = parseMarkdown(source)
  const state = EditorState.create({schema, doc: parsed.doc})
  const doc = state.apply(state.tr.insertText("!", 1)).doc
  assert.equal(serialize(doc, parsed.sourceOf, parsed.profile).source, `!${source}`)
})

test("copied plugin blocks parse back with their fence and attributes", () => {
  const rule = (schema.nodes.plugin_block.spec.parseDOM ?? [])[0] as {getAttrs: (dom: HTMLElement) => unknown}
  const raw = "```md-plugin example.v1\n{}\n```"
  const dom = (attrs: string | null) => ({textContent: `${raw}\n`,
    getAttribute: (name: string) => (name === "data-plugin-id" ? "example.v1" : name === "data-plugin-attrs" ? attrs : null)}) as unknown as HTMLElement
  assert.deepEqual(rule.getAttrs(dom(JSON.stringify({state: "ready", fenceChar: "~", fenceLength: 4, body: "{}", extra: 1}))),
    {pluginId: "example.v1", raw, state: "ready", fenceChar: "~", fenceLength: 4, body: "{}"})
  assert.deepEqual(rule.getAttrs(dom("not json")),
    {pluginId: "example.v1", raw, state: "unknown", fenceChar: "`", fenceLength: 3, body: ""})
})
