import assert from "node:assert/strict"
import {test} from "node:test"
import {relativeDatabaseReference, resolveDatabaseBinding} from "../src/file-database/binding.js"

const nestedDocument = {repositoryId: "host-workspace", relativePath: "notes/projects/overview.md"}

test("embedded databases resolve relative to the containing document and retain host identity", () => {
  for (const [reference, directoryPath] of [
    ["./content", "notes/projects/content"],
    ["../content", "notes/content"],
    ["../../content", "content"],
    ["./", "notes/projects"],
    ["../..", ""],
    ["../../content/../", ""],
    ["../content/./drafts/", "notes/content/drafts"],
    ["../Content pages", "notes/Content pages"],
  ]) {
    assert.deepEqual(resolveDatabaseBinding(nestedDocument, reference!), {repositoryId: "host-workspace", directoryPath})
  }
  assert.deepEqual(resolveDatabaseBinding({repositoryId: "another-host", relativePath: "overview.md"}, "./content"), {repositoryId: "another-host", directoryPath: "content"})
})

test("unsafe bindings cannot escape the host workspace or select an origin", () => {
  for (const reference of [
    "", "/content", "//server/content", "C:/content", "C:\\content", "http://example.com", "https:content", "file:///content",
    "../../../content", "../../content/../../outside", "../\\content", "content\0secret", "content\nsecret", "content\u007fsecret",
    "content//drafts", "../.git", "../.JJ/objects", "x".repeat(1025),
  ]) assert.throws(() => resolveDatabaseBinding(nestedDocument, reference), Error, reference)
  for (const relativePath of ["/note.md", "../note.md", "notes//note.md", "C:/note.md", "notes/.git/note.md", ""]) {
    assert.throws(() => resolveDatabaseBinding({repositoryId: "host", relativePath}, "./content"))
  }
  assert.throws(() => resolveDatabaseBinding({repositoryId: "host", relativePath: `${"x".repeat(1020)}/n.md`}, "longfolder"))
})

test("chooser references round-trip nested, adjacent and root database folders", () => {
  for (const [documentPath, directoryPath, reference] of [
    ["overview.md", "content", "./content"],
    ["overview.md", "", "./"],
    ["notes/overview.md", "content", "../content"],
    ["notes/overview.md", "notes", "./"],
    ["notes/projects/overview.md", "notes/content", "../content"],
    ["notes/projects/overview.md", "", "../.."],
    ["notes/projects/overview.md", "other/deep/content", "../../other/deep/content"],
  ]) {
    assert.equal(relativeDatabaseReference(documentPath!, directoryPath!), reference)
    assert.deepEqual(resolveDatabaseBinding({repositoryId: "host", relativePath: documentPath!}, reference!), {repositoryId: "host", directoryPath})
  }
  for (const directoryPath of ["../outside", "folder/../other", "/content", "https://example.com", ".git", "folder\\content"]) {
    assert.throws(() => relativeDatabaseReference("overview.md", directoryPath))
  }
})
