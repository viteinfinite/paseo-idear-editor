import test from "node:test"
import assert from "node:assert/strict"
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {createWorkspace} from "../server/workspace.mjs"

async function fixture(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "idear-paseo-"))
  t.after(() => rm(parent, {recursive:true, force:true}))
  const root = path.join(parent, "root")
  await mkdir(path.join(root,"tasks"), {recursive:true})
  const put = (name, source) => writeFile(path.join(root,name),source)
  await put("notes.md", "# Notes\n")
  await put("tasks/.idear", "database: true\nproperties:\n  tags: {type: multiselect, options: [paseo]}\n")
  const source = "---\r\nstatus: 'In progress' # keep this\r\ntags: [paseo]\r\nscore: 2\r\n---\r\n\r\nBody with spacing.  \r\n"
  await put("tasks/first.md",source)
  return {root, parent, workspace:createWorkspace(root), source}
}

test("discover documents and databases, edit only selected scalar spans and create distinct records", async t => {
  const {root, workspace, source} = await fixture(t)
  assert.deepEqual(await workspace.index(), {databases:["tasks"],files:["notes.md","tasks/first.md"]})
  const {records,metadata} = await workspace.listDatabase("tasks")
  const record = records[0]
  assert.deepEqual(record.readOnlyFields, ["tags","score"])
  assert.equal(record.title,"First")
  const update = fields => workspace.updateRecord({directoryPath:"tasks",recordId:record.id,fields,expectedVersion:record.version})
  await assert.rejects(update({tags:"no"}), /Markdown source/)
  const changed = await update({status:"Done"})
  assert.equal(changed.status,"Done")
  assert.equal(await readFile(path.join(root,"tasks/first.md"),"utf8"), source.replace("'In progress'", '"Done"'))
  await assert.rejects(update({status:"Overwritten"}), /changed on disk/)
  const create = () => workspace.createRecord({directoryPath:"tasks",field:"status",value:"Done",expectedVersion:metadata.version})
  const newRecords = await Promise.all([create(),create()])
  assert.deepEqual(newRecords.map(record => record.id).sort(), ["untitled","untitled-2"])
  assert.equal((await workspace.listDatabase("tasks")).records.length, 3)
})

test("read and save stay within the selected workspace and reject concurrent stale saves", async t => {
  const {root,parent,workspace} = await fixture(t)
  await mkdir(path.join(root,".hidden"))
  await writeFile(path.join(parent,"external.md"),"private")
  await symlink(path.join(parent,"external.md"),path.join(root,"linked.md"))
  await symlink(parent,path.join(root,"linked-dir"))
  for (const relative of ["../external.md","linked.md","linked-dir/external.md",".hidden/a.md", "notes.md/../notes.md"]) {
    await assert.rejects(workspace.readDocument(relative))
    await assert.rejects(workspace.saveDocument(relative,"new","stale"))
  }
  assert.equal(await readFile(path.join(parent,"external.md"),"utf8"),"private")
  assert.deepEqual((await workspace.index()).files, ["notes.md","tasks/first.md"])
  const opened = await workspace.readDocument("notes.md")
  const results = await Promise.allSettled(["first","second"].map(source => createWorkspace(root).saveDocument("notes.md",source,opened.version)))
  assert.equal(results.filter(result => result.status === "fulfilled").length,1)
  assert.match(results.find(result => result.status === "rejected").reason.message,/changed on disk/)
})

test("create a new marked folder without converting or overwriting existing folders", async t => {
  const {root, workspace} = await fixture(t)
  const create = directoryPath => workspace.createDatabase({directoryPath})
  await mkdir(path.join(root,"existing"))
  await assert.rejects(create("existing"), {code:"EEXIST"})
  await assert.rejects(readFile(path.join(root,"existing/.idear")), {code:"ENOENT"})
  await assert.rejects(create("../outside"))
  await assert.rejects(create(""))
  const {metadata} = await create("existing/roadmap")
  assert.deepEqual((await workspace.listDatabase("existing/roadmap")).metadata.properties.status.options, ["Draft"])
  assert.deepEqual((await workspace.index()).databases, ["existing/roadmap","tasks"])
  const row = await workspace.createRecord({directoryPath:"existing/roadmap",field:"status",value:"Draft",expectedVersion:metadata.version})
  assert.equal(row.status,"Draft")
  await assert.rejects(create("existing/roadmap"), {code:"EEXIST"})
  assert.equal((await workspace.listDatabase("existing/roadmap")).records.length,1)
})

test("an invalid database marker leaves its Markdown files available", async t => {
  const {root, workspace} = await fixture(t)
  await writeFile(path.join(root, "tasks/.idear"), "properties: [")
  const index = await workspace.index()
  assert.deepEqual(index.files, ["notes.md", "tasks/first.md"])
  assert.deepEqual(index.databases, [])
  assert.match(index.warnings[0], /tasks\/\.idear/)
})
