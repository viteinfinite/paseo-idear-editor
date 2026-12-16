# Idear Editor for Paseo

Install on the machine that runs the Paseo daemon, with Node.js 22.16 or later and Paseo 0.19.2 or later:

```sh
paseo plugin install git:https://github.com/viteinfinite/paseo-idear-editor.git
paseo plugin ls
```

Paseo installs the dependencies and builds the editor bundle. Enable plugins under **Settings → Plugins** on the selected daemon. To update, run `paseo plugin update idear-editor`.

To develop the plugin, install it from a checkout instead. Paseo does not build directory installs, so run `npm ci && npm run build`, then `paseo plugin install "$PWD"`. After each change, run `npm run build` and `paseo plugin reload idear-editor`.

The editor follows the active Paseo theme and compact layout. You can change **Settings → Appearance** while editing. The open document, selection, and draft stay in the same panel. The panel uses the [Paseo plugin theme and layout contract](https://github.com/getpaseo/paseo/blob/f347759cbe473ce56441082bd3c1b077b57cde1d/public-docs/plugins/reference.md#theme-and-layout).

Open a workspace and choose **Open Idear Editor** in Command Center. To open a specific Markdown file, choose **Open with → Idear Editor** in its file tab. Select a passage in the Markdown editor to open **Discuss selected text**. Type your message in the floating box and use `@` there to choose an agent session in this workspace or a colleague who has joined mentions. Tab or Enter accepts a suggestion. A line under the message says who will see it: mentioning an agent sends only to that agent; otherwise the message is posted to workspace discussions. Enter sends once someone is mentioned; to post without a mention, click **Post to workspace**. Escape dismisses the draft. The quote, file path and source location accompany the message.

Use the Markdown toolbar to change the block type, format selected words, edit links, or insert a table. Press ⌘F to find in the document, or ⌥⌘F to find and replace (Ctrl+F and Ctrl+Alt+F elsewhere); both are also under **More actions** → **Find and replace**. Enter or ⌘G moves to the next match, with Shift for the previous one. **Block actions** moves or deletes the current block. Undo and Redo follow your own edits in the shared document.

Edits save automatically to the workspace Markdown file on the Paseo daemon. **Save document** (⌘S on macOS, Ctrl+S elsewhere) writes pending edits immediately. **Synced** means the daemon has acknowledged them. Saving in Paseo does not create a named checkpoint or push to Git.

**Send to @agent** sends your message, and the quoted passage directly to that agent. After Paseo accepts the message, its chat opens in the main pane and Idear moves to Explorer. On phones the chat takes the screen, with the editor available in Explorer. **Post to workspace** shares the discussion with everyone in the workspace and keeps you in the editor. Choosing both an agent and a colleague offers a combined action.

For colleague mentions, each person can open **Discussions**, enter their display name, and choose **Join mentions**. These are public, workspace-specific names. Anyone with workspace access can read the posts in **Discussions**. The daemon stores discussions separately from the Markdown files.

Use the editor's picker to open a file database. Two clients connected to the same daemon and workspace can edit the same Markdown file together.

Web and Electron clients on 0.19.2 use a sandboxed browser frame. Native iOS and Android clients require a Paseo app build exposing the SDK’s `HtmlFrame` component, available in [Paseo source](https://github.com/getpaseo/paseo/tree/f347759cbe473ce56441082bd3c1b077b57cde1d). The published 0.19.2 SDK lacks the native component.

The editor bundle and stylesheet load locally. Workspace operations use Paseo’s plugin RPC connection, including when a client connects to a remote daemon. The daemon stores edits in the workspace Markdown files. No separate collaboration service is required.

Open documents, **Refresh**, **New database**, **View source** and **Save now** from the **More actions** (⋯) menu. Use **New database** to create a marked folder, then add a record. Database changes from another client appear on refresh. If a Markdown file changes outside the shared editor, **Recover draft** lets you copy your version while reopening the saved file.

The Markdown editor lives in `editor/`. It was copied from the `experiments/markdown-editor` folder of the Idear repository (commit `57634f4`) and is maintained here separately.

Run the daemon-side and editor tests with `npm test`. After `npx playwright install chromium`, `npm run test:e2e` exercises two sandboxed panels against a temporary workspace.
