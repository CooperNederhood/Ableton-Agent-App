# Desktop app

The desktop app (`apps/desktop`) is the main way people use Signature. It is
an Electron app with a React UI: you chat with agents, watch their tool
activity, approve changes to your Live Set, and inspect history. It runs the
same agent core as the [CLI](cli.md); it just adds a visual layer on top.

## Push to talk

On Apple Silicon with macOS 14 or later, select a chat in Signature. Hold
**Option+Shift+/** (Option+?) even while working in Live, speak into the
default input, then release. Signature sends the transcript automatically
without changing your typed draft. The first use requests microphone access
and downloads Parakeet V3. Signature shows a progress bar, and the Mac menu
bar shows the download percentage even when Live is in front. Allow the
request and hold the shortcut again if
you released it during the prompt.

The Swift helper (`apps/desktop/voice`, Swift 6 or later) registers just this
shortcut, keeps audio in memory and uses FluidAudio locally. Only the text
goes through normal agent messaging, which may use a cloud provider.
If the target chat, mode or selected context changes, the message is not sent.
Automation runs do not register the shortcut.

## Three processes, one trust boundary

Electron splits an app into separate processes. We use that split as a
security boundary (see [ADR 0001](decisions/0001-electron-security-boundary.md)).

| Process      | Code                            | What it does                                                                                                                |
| ------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Main**     | `apps/desktop/src/main/`        | Trusted Node.js process. Owns Copilot, the Ableton bridge, storage, credentials, installers, logging.                       |
| **Preload**  | `apps/desktop/src/preload/`     | Tiny script that exposes one typed object, `window.desktop`, to the page.                                                   |
| **Renderer** | `apps/desktop/src/renderer/`    | The React UI. Untrusted: no Node, no filesystem, no sockets, no credentials.                                                |

The window is created in `main/window-options.ts` with `contextIsolation`,
`sandbox` and `webSecurity` on and `nodeIntegration` off. `main/main.ts` also
blocks in-app navigation and only opens `https://` links in the system browser.
The renderer page has a Content Security Policy in `renderer/index.html`.

The practical rule: if the UI needs a new capability, you add a new typed IPC
channel. There is no generic "invoke anything" escape hatch.

```mermaid
flowchart LR
  R[Renderer<br/>React UI] -- "window.desktop.*" --> P[Preload<br/>validates with Zod]
  P -- "ipcRenderer.invoke(channel)" --> M[Main<br/>ipc.ts handlers]
  M --> S[HeadlessDesktopService]
  S --> RT["createAgentRuntime()<br/>(@ableton-agent/runtime)"]
  RT --> B[Ableton bridge] --> L[Remote Script in Live]
  S -- "app:event" --> P -- typed events --> R
```

## How the UI talks to the core (IPC)

IPC (inter-process communication) is how the renderer asks main to do things.

- **Contracts.** `apps/desktop/src/contracts.ts` defines `ipcSchemas`: one Zod
  request schema and one response schema per channel, such as `agents:send`,
  `approvals:resolve`, `ableton:snapshot` or `event-history:search`. It also
  defines `appEventSchema` for pushed events.
- **Preload.** `preload/api.ts` builds the `DesktopApi` object. It parses every
  request before sending and every response after receiving. Read queries also
  get a fresh trace/correlation/causation ID tuple so the work can be followed
  in History.
- **Main.** `main/ipc.ts` registers one handler per channel. Each handler
  rejects senders that are not our own window, parses the request again, calls
  the service, and parses the response before returning it.
- **Events.** Main pushes application events (assistant text, operation
  progress, approvals, connection changes, and so on) on a single `app:event`
  channel. The renderer folds them into display state in `renderer/state.ts`.
  The UI derives state from these typed events, never from assistant prose.

Behind the handlers, `main/composition.ts` builds the app: it calls
`createAgentRuntime()` from `@ableton-agent/runtime` (the same composition the
CLI uses) and wraps it in `HeadlessDesktopService`
(`main/headless-desktop-service.ts`). That service holds no Electron UI code,
so it can be tested without a window. See [architecture.md](architecture.md)
for the bigger picture and [agent.md](agent.md) for the agent runtime itself.

### Startup in short

1. Resolve the storage profile and load preferences. Data lives under
   `~/.live-agent/profiles/{profile}/` (see [storage.md](storage.md)).
2. Find the bridge token: `ABLETON_AGENT_TOKEN` if set, otherwise the
   `.ableton-agent-token` file in the installed Remote Script folder
   (`main/bridge-credentials.ts`). The token stays in memory only.
3. Compose the runtime, connect to Live, and pick the App session that belongs
   to the open Live Set (or start a fresh one).
4. Open the window.

Only one copy of the app runs at a time. An `ableton-agent://session/<id>` link
resumes a saved session (`main/lifecycle.ts`).

## Screens

A narrow icon rail on the left switches screens (list in `renderer/App.tsx`).
Each item is an icon with a short label: Workspace, Agents, Skills, Memory,
Wiring, Sessions, and Profile at the bottom. **More** holds Outputs and
Settings, plus **Browser** and **Diagnostics** when **Show advanced views** is
on in Settings. An in-app link can still open an advanced view. The top bar
shows the Live connection LED, the Set name and tempo, **Arm all** for the
Machine Listening monitors (its ▾ arms or disarms one track), the profile, and
the agent picker.

| Screen          | What you do there                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **Workspace**   | The main screen. Three columns: Tracks, Conversation, Inspector. The chat composer lives only here.                       |
| **Agents**      | Browse agents, start/rename/reset active ones, pick each agent's colour, and edit its behavior, tools, edit scope and events. |
| **Skills**      | Read and edit `SKILL.md` skills, see which agents use one, and insert it into chat. Skills also work as slash commands.   |
| **Memory**      | Read memory topics as tiles, move them between scopes, delete them, or start an `/update-memory` edit in chat.             |
| **Outputs**     | Route MIDI/audio observations from Max for Live devices to agents; see listening passes and stored listening context.     |
| **Wiring**      | Connect monitors, Live Events and scheduled messages to agents. **History** opens the event journal. |
| **Browser**     | Look through Live's browser and installed plug-ins.                                                                        |
| **Profile**     | A scope ladder counts agents, skills and memory per scope (click a count to open that list), above the full file manager. |
| **Diagnostics** | Check the bridge, Remote Script compatibility, Copilot auth; copy a summary or export a support bundle.                    |
| **Sessions**    | List saved App sessions and resume one.                                                                                    |
| **Settings**    | Approval policy, work timeout, reasoning visibility, ports, Remote Script location, logging, history retention, "Always on top", "Show advanced views". |

Agents, Skills and Memory share one layout (`renderer/scope-library.tsx`):
scope chips in the bar filter a list on the left, and the reader on the right
shows the item's scope with **Move ▾**. The menu lists every scope; ones that
don't exist yet (Project needs a Set saved in a Live Project folder) are greyed
out with the reason. Bundled items are locked and offer
**Duplicate to Profile** instead. A memory topic can be changed through chat
(**Edit in chat**) or by editing its Markdown file directly
(**Update manually**); a manual save is refused if the file changed since it
was opened. Scope colours (System grey, Profile gold,
Project teal, Session purple) appear only on scope chips, row strips and the
ladder; agent colours mark sub-agent work; Live track colours mark tracks. The
design rules live in `.github/skills/frontend-design/SKILL.md`.

A few Workspace details worth knowing:

- **Conversation.** Assistant replies are rendered Markdown. Each tool call is a
  compact row that you can expand to see the request, result, and any failure
  with a hint on how to fix it. Calls made by a sub-agent use that agent's
  colour and a chip with its name; the `task` call that launches a sub-agent
  has the same colour. A call aimed at a track shows a chip with
  that track's name in its Live colour. A turn reads top to bottom: your message, its
  tool calls, then the reply. The in-progress reply stays last, and the
  conversation follows new activity while you are scrolled to the end; scroll
  up to stop following, and sending a message resumes it.
- **Composer.** While the agent is working, Enter steers its current task;
  Shift+Enter inserts a new line. Click the clock immediately left of Stop to
  queue the message for later instead. Stop still cancels the active work.
  While the slash menu is
  open, Tab or Enter completes the highlighted command; Enter on a fully typed
  command such as `/yolo` runs it. The **Plan | Interactive**
  switch on top (or `/plan`, or Shift+Tab) changes the selected agent's mode.
  Interactive is orange; Plan turns the composer blue and adds a "Plan mode"
  banner, because nothing in Live will change. Selected
  tracks, clips and devices are attached as context chips. The model picker
  beside the mode button shows the current model, including the SDK's preferred
  model when the agent inherits its default. Changing it affects only this chat.
  On the next typed message, voice message or skill request, the old model
  compacts any conversation history before the session
  switches models and answers. Picking the current model cancels a pending
  change. Reopening the chat keeps its applied model; new instances still
  start with the definition's default from Agents.
- **Inspector.** Modular tabs for the current Selection, the session Plan,
  pending Approvals, memory or skill drafts to review, and Context. You can
  reorder and split them. Choose **+ → Wiring** to see each monitored track
  and its current listening state without leaving the conversation.
  Context shows the selected conversation's latest
  Copilot-reported token usage and limit. A segmented bar with matching colored
  labels separates system messages, tool definitions, and conversation, in that
  order; used tokens without a reported breakdown are neutral. It counts
  completed and failed compactions observed since the app connected to that
  conversation, not historical ones.
- **Hiding panels.** Both sidebars and the top bar can be hidden, down to a
  small chat-only window (320×360).

[live-events.md](live-events.md), [listening.md](listening.md) and
[observability.md](observability.md) cover Wiring, Outputs and History in depth.

### Attaching clips to a connection

Click the wire from a scheduled message, Live Event or Monitor to a chat
agent. Under **Project context**, add a track and choose all Session clips,
the playing clip, or specific clips. Specific clips follow edits to those
clips, not the current Workspace selection. Each recipient has its own rules.
The Set saves the selections, not a copy of the notes.

**Preview** shows the text prepared for this connection now, including MIDI
notes and available slots. What reaches the agent can change as playback
advances or when other reports share the [turn budget](live-events.md#project-context-on-connections).
Removing the attachment does not change the schedule or disconnect the wire.

### Scheduled messages in Wiring

In Wiring, create a [scheduled message](live-events.md#scheduled-messages),
connect it to one or more chat agents and enter a prompt such as
“Write a new drum variation in an unused Session slot on Drums. Don't launch
it.” With the default interval, the first request goes out after 16 bars of
playback and repeats every 16 bars. The interval controls when the agent gets
the request, not when it finishes. Each turn can use model credits.
Select the schedule to edit, pause or delete it.

### Memory and skill review

`/update-memory` and `/learn-skill` drafts are reviewed like plans. When the
agent submits a draft, the Inspector gets a **Review draft** tab and the
composer shows **Approve & publish**, **Request changes** (with feedback) and
**Discard**.

The tab shows:

- a scope ladder (System ◆, Profile ●, Project ■, Live Set ▲, Session ○), each
  with its own colour. Clicking a rung moves every movable file there; locked
  scopes are disabled and say why on hover;
- each file with an added, modified or deleted badge, `+N −M` line counts and
  its own scope picker (deleted topics stay where they are);
- a topic budget meter per memory scope; and
- Diff, Preview and Source views. Changing scope re-diffs against that scope's
  current content.

The publish button takes the target scope's colour. It is disabled, with the
reason shown, when a move would exceed a topic limit, collide with another
file, or publish a skill hidden by a narrower one. Code:
`ArtifactReviewModule` in `renderer/App.tsx`.

After publishing, memory topics also appear in **Profiles** under a
**Memory topics** group at each System, Profile, Project and Session node.
Copy, move (drag, or Cut and Paste), rename and delete work like they do for
skills, and both scopes' `INDEX.md` files are rebuilt together. Topics can't
be disabled. The Profiles tree has no Live Set level, so Live Set memory is
managed only through `/update-memory`.

## Approvals

Read-only tools run without asking. Tools that change the Live Set ask first,
depending on the policy in Settings (`main/approvals.ts`):

| Policy                  | Behavior                                                    |
| ----------------------- | ----------------------------------------------------------- |
| Always ask              | Ask for every tool call, including reads.                   |
| Risky changes (default) | Reads run automatically; every change asks.                 |
| Approve all             | Approve everything without prompting.                       |
| Deny all changes        | Refuse every change.                                        |

When a change needs approval, the Inspector's **Approval** tab shows the
title, a risk level (low/medium/high, derived from the tool's metadata),
a summary, and the affected objects, with **Approve** and **Deny** buttons.
Destructive changes carry a warning. The decision goes back over the
`approvals:resolve` channel.

The composer also understands `/yolo` (same as `/yolo on`), `/yolo on|off`,
and `/yolo on|off all`.
It turns on automatic approval for the selected agent (or all active agents)
without changing the global policy. "Deny all" still wins.

Auto-approval only skips the human prompt. Schema validation, per-agent tool
and scope limits, target identity checks, and post-change verification all
still run. See [safety.md](safety.md).

The composer is also replaced in place by two other human-in-the-loop prompts:
questions the agent asks you (a form built from the agent's schema), and plan
approval (approve, request changes, or exit).

## Debug automation mode

Coding agents sometimes need to drive the real, visible app end to end. For
that, the app has an opt-in automation mode
([ADR 0005](decisions/0005-desktop-automation-mcp-adapter.md)).

```bash
pnpm desktop:dev -- \
  --automation \
  --automation-profile /absolute/path/to/fresh-profile \
  --automation-descriptor /absolute/path/automation-endpoint.json \
  --automation-agent default \
  --automation-yolo
```

| Flag                      | Meaning                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--automation`            | Turn the mode on. All other flags are rejected without it.                                                 |
| `--automation-profile`    | Required absolute path. All app data for this run lives here, away from your normal profile.               |
| `--automation-descriptor` | Where to write the discovery file. Defaults to `automation-endpoint.json` inside the profile.              |
| `--automation-agent`      | Select (or create) an active agent from this definition at startup.                                        |
| `--automation-yolo`       | Turn on auto-approval for that agent. Requires `--automation-agent`.                                       |

In this mode, main starts a small authenticated server on `127.0.0.1` with a
random port (`main/automation-host.ts`, protocol in `packages/debug-control`).
It writes owner-only discovery and secret files and removes them on shutdown.

`apps/debug-mcp` is a separate stdio MCP server that reads the descriptor and
exposes exactly one tool, `send_user_message`. It sends a plain-text message to
the currently selected agent, which then appears in the UI like a normal user
turn. The tool returns as soon as the message is accepted. It does not wait for
the agent to finish, so you check results in the UI and in Live
(computer-use, screenshots). Normal launches never start this server.

The root `README.md` has a step-by-step quickstart, and the
`desktop-ux-testing` skill describes the full test loop. See also
[testing.md](testing.md).

## Running it

| Command              | What it does                                                                       |
| -------------------- | ---------------------------------------------------------------------------------- |
| `pnpm desktop:dev`   | Vite dev server + Electron. Renderer hot-reloads; restart for main/preload edits.  |
| `pnpm desktop:debug` | Same, with debug logging and DevTools opened.                                      |
| `pnpm desktop:dist`  | Build a packaged app. See [packaging.md](packaging.md).                            |

## Where to look in the code

| Topic                         | Path                                                     |
| ----------------------------- | -------------------------------------------------------- |
| Window security options       | `apps/desktop/src/main/window-options.ts`                |
| App entry and lifecycle       | `apps/desktop/src/main/main.ts`, `main/lifecycle.ts`     |
| IPC channels and schemas      | `apps/desktop/src/contracts.ts`                          |
| IPC handlers                  | `apps/desktop/src/main/ipc.ts`                           |
| `window.desktop` API          | `apps/desktop/src/preload/api.ts`                        |
| Service composition           | `apps/desktop/src/main/composition.ts`                   |
| Desktop service (no Electron) | `apps/desktop/src/main/headless-desktop-service.ts`      |
| Approval policy               | `apps/desktop/src/main/approvals.ts`                     |
| UI and reducer                | `apps/desktop/src/renderer/App.tsx`, `renderer/state.ts` |
| Automation mode               | `apps/desktop/src/main/launch-options.ts`, `main/automation-host.ts` |
| Debug MCP adapter             | `apps/debug-mcp/src/main.ts`                             |
