import {defineRpc} from "@getpaseo/plugin"
import {z} from "zod"

const workspaceId = z.string().min(1)
const path = z.string().max(4096)
const expectedVersion = z.string().min(1)

const discussionInput = z.object({
  requestId: z.string().uuid(), path, location: z.string().min(1).max(4096),
  quote: z.string().min(1).max(49152), message: z.string().trim().min(1).max(4000),
  files: z.array(path).max(64), colleagues: z.array(z.string().uuid()).max(64),
})
export const selectionInput = discussionInput.extend({agents: z.array(z.string().min(1).max(256)).max(1)})

export const editorOperation = z.discriminatedUnion("method", [
  z.object({method: z.literal("index"), args: z.object({})}),
  z.object({method: z.literal("listColleagues"), args: z.object({})}),
  z.object({method: z.literal("registerColleague"), args: z.object({name: z.string().trim().min(1).max(80)})}),
  z.object({method: z.literal("listDiscussions"), args: z.object({before: z.string().uuid().optional()})}),
  z.object({method: z.literal("postDiscussion"), args: discussionInput}),
  z.object({method: z.literal("submitSelection"), args: selectionInput}),
  z.object({method: z.literal("createDatabase"), args: z.object({directoryPath: path})}),
  z.object({method: z.literal("listDatabase"), args: z.object({directoryPath: path})}),
  z.object({method: z.literal("updateRecord"), args: z.object({
    directoryPath: path, recordId: z.string(), fields: z.record(z.string(), z.string()), expectedVersion,
  })}),
  z.object({method: z.literal("createRecord"), args: z.object({
    directoryPath: path, field: z.string(), value: z.string(), expectedVersion,
  })}),
])
export const workspaceRpc = defineRpc({
  name: "idear.workspace",
  input: z.object({workspaceId, operation: editorOperation}),
  output: z.unknown(),
})

export const syncArgs = z.object({
  path, generation: z.string().optional(), vector: z.string().optional(), update: z.string().optional(),
})
export const syncRpc = defineRpc({
  name: "idear.sync",
  input: z.object({workspaceId, args: syncArgs}),
  output: z.object({generation: z.string(), update: z.string(), vector: z.string()}),
})
