function formatMessage({message, quote, path, location, files}) {
  const passage = quote.split("\n").map(line => "> " + line).join("\n")
  const sections = [message, `Selected passage in ${path} (${location})\n${passage}`]
  if (files.length) sections.push("Referenced files\n" + files.join("\n"))
  return sections.join("\n\n")
}

export async function submitSelection(workspaceId, documents, discussions, agents, selection) {
  const {agents: [agentId], ...discussion} = selection
  if (!agentId) {
    await discussions.postDiscussion(workspaceId, documents, discussion)
    return {status: "Posted to workspace discussions."}
  }

  const ref = agents.ref(agentId)
  const target = (await ref.refresh())?.agent
  if (!target || target.id !== agentId || target.workspaceId !== workspaceId || target.background ||
      target.internal || target.archivedAt) {
    throw new Error("The selected agent is unavailable in this workspace.")
  }
  // A "closed" agent is stored but unloaded; Paseo loads and resumes it when it receives the message.
  const prompt = formatMessage(discussion)
  if (!discussion.quote.trim() || Buffer.byteLength(prompt) > 48 * 1024) {
    throw new Error("Select a passage and keep the message and references within 48 KiB.")
  }

  const publish = discussion.colleagues.length > 0
  if (publish) {
    // The discussion store checks the files and colleague membership and deduplicates requestId.
    await discussions.postDiscussion(workspaceId, documents, discussion)
  } else {
    for (const path of new Set([discussion.path, ...discussion.files])) await documents.readDocument(path)
  }
  try {
    // Paseo keys its queue admission receipt by agent and message ID. Reuse it even
    // when a response was lost or the plugin restarted between the post and send.
    await ref.send(prompt, {messageId: discussion.requestId, activeTurnBehavior: "queue"})
  } catch (error) {
    if (!publish) throw error
    throw new Error("Posted to workspace discussions. Agent delivery was not confirmed. " +
      (error instanceof Error ? error.message : String(error)))
  }
  return {agentId, status: publish ? "Posted to workspace discussions and sent to the agent." : "Sent to the agent."}
}
