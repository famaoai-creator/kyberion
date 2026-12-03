---
title: Action Playbook (converse / hands / move — which executor for which target)
category: Orchestration
tags:
  [
    orchestration,
    action,
    computer-use,
    browser-actuator,
    system-actuator,
    terminal-actuator,
    presence,
    voice,
    tts,
    navigation,
  ]
importance: 8
author: Ecosystem Architect
last_updated: 2026-11-28
role_affinity: [ecosystem_architect, mission_controller, implementer, operator]
phase_affinity: [alignment, execution]
---

# Action Playbook

The counterpart of the [perception playbook](./perception-playbook.md): when an
agent has to **act** — say something, operate a screen or a terminal, go somewhere —
which layer to use. Japanese: [action-playbook.ja.md](./action-playbook.ja.md).
Which capabilities still lack a single verb (authoring, image / video generation, the
memory axis) is tracked in
[capability-verb-inventory.md](./capability-verb-inventory.md).

Unlike perception there is no single command per action. Actions are split **by
target** on purpose (a web page, a desktop app and a terminal need different
executors and different approval gates). The rule is: pick the target, then the
narrowest rung of the ladder that can do it.

## 1. Pick the narrowest rung (native op ladder)

1. An exact deterministic op or existing pipeline (`pipelines/`).
2. An existing actuator op or governed CLI (`pnpm kyberion …`).
3. A browser / session operation.
4. Desktop GUI actions — only when no API or CLI can express the task.

Source: [native-op-ladder.md](./native-op-ladder.md). Raising the rung needs a reason.

## 2. Hands (手を動かす) — executor by target

All three speak the same `computer_interaction` contract
(`knowledge/product/schemas/computer-interaction.schema.json`, `target.executor`).
They are **not duplicates**; their action sets do not overlap.

| Target                   | Executor                                                                                                                              | Typical actions                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web page                 | `pnpm kyberion browser control …` (agent-driven, real browser), `browser-actuator` (Playwright pipeline), `pnpm kyberion browser run` | `goto`, snapshot → `click_ref` / `fill_ref` / `fill_secret_ref`, scroll, `extract_text_ref`, `screenshot`; passkey/WebAuthn via `type:"control"` (`setup_passkey_authenticator`) + `type:"apply"` (`register_passkey`, `authenticate_passkey`) steps — the virtual authenticator lives only within one pipeline run |
| Desktop app / OS         | `system-actuator` `computer_interaction` (os-automation-bridge)                                                                       | `activate_application`, click / move, focused-input type / submit, tabs by title/url, `open_path`                                                                                                                                                                                                                   |
| Terminal / shell session | `terminal-actuator` (PTY)                                                                                                             | spawn / write / poll / kill session, `shell_command`; cross-process sessions via `pnpm terminal <action> --params '<json>'` (Unix-socket daemon in `active/shared/runtime/terminal-daemon/`; `pnpm terminal serve                                                                                                   | status | stop` manages it) |
| Files / code             | `file` / `code` pipeline ops, or Write / Edit                                                                                         | `write_file`, `regex_replace`                                                                                                                                                                                                                                                                                       |
| Mobile device            | `android-actuator` / `ios-actuator`                                                                                                   | `launch_app`, `open_deep_link`, taps, `capture_screen`                                                                                                                                                                                                                                                              |
| A document to hand over  | `pnpm kyberion write <brief.json> --out <file>`                                                                                       | pptx / docx / xlsx / pdf from a semantic brief (`media:generate_document`); the inverse of `read`                                                                                                                                                                                                                   |

- **Terminal password prompts are pauses, not failures.** When a `terminal-actuator`
  poll ends at a password-class prompt (`[sudo] password for …:`, `Enter passphrase
for key …:`), it returns `status: awaiting_human_actuation` with
  `pause_kind: secret_prompt` and keeps the session alive. Stage the value with
  `pnpm terminal secret-stage` (hidden stdin → a take-once `channel_id`), then
  `pnpm terminal write --params '{"sessionId":"…","secret_channel_id":"SCH-…"}'`
  (or `secret_handle_id` for a sealed handle scoped to target `terminal-pty`). The
  value never appears in params, poll output or audit — only the channel id does.
  If the prompt was answered some other way, `pnpm terminal resume <sessionId>
[--observation "<terminal tail>"]` clears the pause only after the prompt is
  verified gone (observation or live buffer tail); a drained buffer with no
  observation stays paused.
  `pnpm terminal doctor [--json]` reports the daemon (pidfile, socket, ping) as
  `ok | warn | fail`.
- **Screen capture** is `system:screenshot` / `system:record_screen` — they apply
  screen-frame redaction. The `media-generation` / `vision` capture ops only forward
  there. Page captures: `browser:screenshot` (page video stays on the
  `record_video` session flag — no explicit `browser:record` op yet, by design:
  a recording needs session open → navigate → close lifecycle, which is a
  control-flow op of its own, not a thin capture wrapper).
- On Windows 10 (1703+) and Windows 11, static desktop and foreground-window
  captures use Windows PowerShell and Win32 in the interactive desktop session.
  Desktop capture uses the virtual screen in physical pixels. Foreground
  capture asks the window to render itself. Use
  `pnpm kyberion capture --window --app notepad --list-windows` to find a
  candidate, then pass its title with `--title` for an exact named capture.
  Named capture matches the Windows process and requires a unique visible,
  non-minimized window. It preserves keyboard focus and fails if the target
  disappears or cannot render. Screen recording retains its separate media backend.
  Window evidence is identified by its window selector. Display selection
  applies to screen captures.
  Application inventory uses Windows process information. The desktop audio
  driver uses installed System.Speech voices and plays WAV files through the
  current default output device.
- **Microphone and camera** are `system:record_audio` / `system:capture_photo` /
  `system:record_camera` (camera video is photo-per-frame, low fps by
  construction). Reachable as `pnpm kyberion capture [--screen|--window|--camera]`
  and `pnpm kyberion record screen|audio|camera`. Mobile stays still-image only
  (`capture_screen`); mobile video has no device bridge yet.
- **One-off system ops** run without authoring a pipeline: `pnpm kyberion system <op>`
  (vocabulary: `pnpm kyberion system ops` or cross-actuator `pnpm kyberion ops`)
  wraps one op in a one-step ADF; `system interact <type>` reaches
  `computer_interaction` through the same preflight/approval boundary.
  Raw-command ops (`exec`/`shell`/`run_js`) stay pipeline-only.
- Browser operations follow the canonical [operating checklist](./browser-automation-best-practices.md):
  define success, observe a unique target, act with approval, verify the result, and
  reconcile uncertain effects before retry/resume. A receipt alone is not outcome proof.

**Browser surface — pick it before touching ADF.** Agent-driven browsing does
not begin with a hand-authored ADF envelope: egress ops fail at the approval
gate inside agent sessions, and project-trust approvals bind to _terminal_
runs, not to the agent boundary that requested them. Pick by who is present
and how repeatable the work is:

| Situation                                       | Surface                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent-autonomous browsing (this session drives) | `pnpm kyberion browser control …` — drives the operator's real browser through the bridge. `open`/`navigate`/`tabs` need no grant; page ops (`snapshot`, `click`, `extract`…) need the per-origin grant once via Side Panel "connect this tab". An `open` that needs a human decision prints a request id — decide it with `pnpm kyberion approvals --approve <id> --new-window` (the OS opens a terminal the agent cannot read or type into) |
| Repeatable deterministic flow                   | record → review → procedure (`browser control … export/review/promote`) or a `pipelines/` pipeline — the human reviews the recording once, later runs replay it                                                                                                                                                                                                                                                                               |
| Human-attended one-off at the operator terminal | hand-authored ADF → `pnpm kyberion project-trust request <file>` → human approves → `pnpm pipeline --input <file> --project-trust-approval <id>` run **at that terminal**                                                                                                                                                                                                                                                                     |
| Signed-in / high-blast-radius tenant work       | charter-delegated ops only (e.g. `browser:approval_queue_inspect`) — never ad-hoc login automation                                                                                                                                                                                                                                                                                                                                            |

- Architecture:
  [computer-use-runtime-model.md](../architecture/computer-use-runtime-model.md),
  [os-automation-bridge-model.md](../architecture/os-automation-bridge-model.md).

### Build and improve a Windows desktop procedure

1. Run `pnpm kyberion doctor` in the desktop session that will run the job.
   Check screen, active-window and focused-control readiness independently.
2. Use the application's native API or CLI for changes where available.
   Compose necessary desktop actions under their existing approval rules.
   Insert `pipelines/fragments/app-screenshot.json` after the operation that
   needs visual evidence. Set `application` and `window_title` to bind the
   screenshot to the expected window and use the redacted artifact in the
   next verification step.
3. Inspect the pipeline run and the redacted result before recording success.
   For an ambiguous target, refine the selector. For an unavailable window,
   recheck the app and desktop session before resuming. Record the cause in
   the run or mission evidence and verify the revised workflow before
   promotion. Use the existing [ADF improvement workflow](./actuator-to-pipeline-flow.md)
   for reusable revisions.

## 3. Move (移動する) — part of hands

There is no separate movement layer. "Moving" is a focus change inside a hands
executor: `browser:goto` (a page), `system` `activate_application` / `open_path` /
`activate_tab_by_url` (a desktop app, file or tab), `ios` / `android` `launch_app` /
`open_deep_link` (an app screen). Physical movement (robotics, GPS) does not exist.

On macOS, a `system:screenshot` with an application or window title captures
only one matching on-screen window. An application can be specified by its
name or bundle identifier. Add the window title when the app has multiple
windows. If the target is unavailable, ambiguous, or screen recording
permission is unavailable, the operation fails before capturing the display.
Exact matching checks titles reported by macOS. Prefix and contains matching
also require titles for every candidate window of the application.

From the CLI, use `pnpm kyberion capture --window --app com.apple.finder
--title "Reports" --out active/shared/tmp/reports.png`. Omit `--title`
when the app has one capturable window.
Use `pnpm kyberion capture --window --app com.apple.finder --list-windows`
to discover a title. This reads the requested app's Accessibility window list
without creating an image. An app can report a window even when it is
currently off-screen and unavailable for capture.
Run `pnpm kyberion permissions status` to check Accessibility for window
discovery and Screen Recording for image capture under the current host app.
Run `pnpm kyberion permissions doctor` for a pass/warn/fail readiness report across
Accessibility, Screen Recording, Automation, microphone and camera (exit 1 when a
desktop-control grant is denied). A denial hit mid-action returns
`awaiting_human_actuation` (`pause_kind: tcc_*`), not a failure: grant the host app in
System Settings, confirm with `permissions doctor`, then resume the step.

On macOS, use `computer_interaction` with `open_path` to open a file in its default
app or a directory in Finder. Use `reveal_path` to select the file or directory
in Finder. Both accept a local path, including names with spaces or Japanese
characters, and use the macOS Launch Services command.

Use `pnpm kyberion system interact ax_runtime_status` to check whether the
accessibility runtime is available before requesting an app snapshot. A system
command can return a structured failure receipt and a nonzero exit code together.
For example, `TOOL_UNAVAILABLE` identifies a missing runtime and includes its
recovery strategy. After opening or revealing a file, an independent observation
of the target window is needed to confirm what the user sees.

For a local document, `pnpm kyberion system macos_observe_document --params
'{"path":"active/shared/tmp/report.pdf"}'` uses the default app's macOS
accessibility metadata. It reports an exact file match when the app exposes
one. A match means a window exposed the document path during the scan.
When window enumeration or document metadata is incomplete, the result
states that observation was unavailable. A completed scan with no match
means the path was absent from the default app's observed windows. The
command outputs only the observation status, handler identifier, and any
availability reason.

## 4. Converse (会話する)

| Need                                     | Use                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Answer a person on any text channel      | the surface conversation seam `runSurfaceMessageConversation` (`libs/core/surface/surface-runtime-orchestrator.ts`) — already used by `ask`, Slack / Telegram / Discord / iMessage satellites, voice-hub, concierge, Chronos                                                                                                                     |
| Ask Kyberion from the terminal           | `pnpm kyberion ask "<text>"`                                                                                                                                                                                                                                                                                                                     |
| Send a message out                       | `presence:dispatch` with a channel prefix (`slack:`, `telegram:` …)                                                                                                                                                                                                                                                                              |
| Say something aloud / make an audio file | `pnpm kyberion speak "<text>" [--out <file>]`; stream incremental text with `--stream --segment "..."` (repeat `--segment`) and choose a CoreAudio output with `--device "<exact name>"`. A sole output is selected automatically; with multiple outputs, `--device` is required. In pipelines use `voice:generate_voice` / `voice:speak_local`. |

Audible playback can use a valid delegation for the executing agent and output target. If human approval is required, use `pnpm kyberion approvals --approve <approval-id>`, then rerun with the same arguments and the reported `--invocation-id <id>`. For an installation-local voice request, check its decision by ID in Concierge Settings → Authority and approvals. Use the same request ID to correlate the decision, execution-boundary check, and outcome in the audit log. Approval alone does not confirm playback. The approval is bound to the operation and its content. If rerendering changes the audio bytes, playback requires a new approval.

For example, stream two Japanese segments to a named output device:

```sh
pnpm kyberion speak --stream --engine qwen3_tts_06b_custom_voice \
  --segment "こんにちは。" --segment "ストリーム再生のテストです。" \
  --device "Mac miniのスピーカー"
```

The streaming path currently requires the local `qwen3_tts_06b_custom_voice` engine and Japanese text. Pass 2–5 non-empty `--segment` values, up to 500 characters total. `--file`, `--out`, `--voice`, and `--rate` are not supported in streaming mode. If only one CoreAudio output is available, `--device` may be omitted; if there are several, use the exact device name shown by the error message. This streams generated audio during playback; it does not read new text from stdin or provide a full listen-and-reply conversation. Use `pnpm kyberion voice conversation-turn` for that conversation workflow.
| Make an image from a prompt | `pnpm kyberion draw "<prompt>" --out <image>` (inverse of `see`): local providers only by default; `--allow-cloud` / `--allow-handoff` opt in, `--ref` needs per-run consent for those, `--dry-run` shows the provider first; in pipelines `media-generation:generate_image` |
| Real-time voice dialogue | `pnpm kyberion voice conversation-turn` — see [voice-interface-protocol.md](./voice-interface-protocol.md) |
| Agent ↔ agent | Co-Session / Peer Messaging — [agent-communication-layer-model.md](../architecture/agent-communication-layer-model.md) |

Do not add a new channel by wiring a reasoning backend directly — register it
behind the surface seam so tenant scope, audit and approval apply.

## 5. Traps

1. **Do not automate the GUI by hand.** `osascript`, `cliclick`, `xdotool`,
   `screencapture`, bare `say`, pyautogui / pynput and ad-hoc Playwright scripts are
   denied by the shell policy (`gui-hand-automation`) and point back here. The
   governed bridges in `libs/core` use them internally with redaction and approval.
2. **Secrets go through `fill_secret_ref`**, never typed as plain text.
3. **Risky actions wait for approval** (delete, send, purchase). Do not work around
   an approval wait by switching executors.
4. **Voice conversation is the one path outside the surface seam** today
   (`realtime-voice-conversation.ts` calls the reasoning backend directly). Keep that
   in mind when auditing what a voice session could reach.
5. **Do not call image-generation APIs or a host `generate_image` tool by hand.** Go
   through `pnpm kyberion draw` so the egress gate, the reference-image consent and the
   audit receipt apply.
