# Even's native agent-integration surfaces as pi-super front-ends

Scope: Even Realities app `com.even.sg` v2.5.0 (Android, Flutter) plus `@evenrealities/even-terminal` 0.20.1 (npm, published 2026-12-01).
Legend: ✅ = verified (source cited), ⚠️ = inferred.

Sources used:
- Help articles: `/tmp/even-g2-privacy/zd/18505639031055-Custom-Agent-Setup-Guide.md` (cited below as **CAG**) and `/tmp/even-g2-privacy/zd/14274515708559-Even-AI.md` (**EAI**).
- Decompiled app strings: `/tmp/even-apk/libapp.str`; Dart file paths: `/tmp/even-apk/dart_files.txt`.
- npm tarball: `/tmp/g2-agent-options/et/package/{README.md,dist/main.js}` (**ET-README**, **main.js**).
- Product page: https://www.evenrealities.com/terminal (saved as `/tmp/g2-agent-options/terminal_page.md`).
- Third-party compatible implementations, cloned to `/tmp/g2-agent-options/repos/`: `pawaca/even-better` (its `docs/PROTOCOL.md`), `lallenlowe/even-terminal-pi` and `jimrandomh/g2mirror`.
- `docs/flutter-integration.md` (the "client contract" the README refers to) is **not shipped**. The npm package contains only `README.md` and `dist/main.js`, and there is no public source repo. ✅ The contract below was rebuilt from the `createApiRouter`, `EventStream`, `MessageLog` and `PiSession` code in main.js, cross-checked against even-better's `PROTOCOL.md`.

---

## A. Even AI → "Agent configuration" → Custom Agent

### A1. What it is and how you trigger it
- ✅ From v2.5.0, **Agent configuration** is open to all users. Built-in choices are Muse, Grok Bot and Hark Pro, each needing a browser sign-in. **Custom agent** takes a URL and a token (EAI).
  - ✅ No Even Hub developer approval is needed (CAG).
- ✅ The selected agent **replaces the Even AI brain**. Activation does not change:
  - ✅ the wake phrase is still "Hey Even" (works with the display off, but not in Silent Mode);
  - ✅ or Menu → Even AI → tap, then **hold the touchpad to talk** (EAI).
- ✅ Built-in commands (brightness, Translate, Navigate, Teleprompt, …) work **only with Even Agent selected**. App string: "This agent doesn't support that. Switch to Even Agent and try again."
- ✅ To switch agents on the glasses: with Even AI in full screen, tap then long-press → contextual menu → **Switch agent** (EAI). You can save several Custom Agents, each with a unique name.
  - ✅ Reserved names: Even Agent, Even AI, Muse, Grok Bot, Hark Pro, Dot (CAG).

### A2. Wire protocol (exact)
✅ All of this is from CAG unless noted.
- Two OpenAI-compatible routes on the same host/port, both using `Authorization: Bearer <token>`:
  - `GET …/v1/models` returns 200 with `{"object":"list","data":[{"id":"…"}]}`. An empty `data` is accepted. Probed only when you tap **Save**: the app replaces the trailing `/chat/completions` in the entered URL with `/models` and keeps any path prefix and query.
  - `POST <entered URL>` (must end in `/v1/chat/completions`, no trailing slash).
    - Headers: `Content-Type: application/json`, `x-openclaw-agent-id: main`.
    - Body: `{"model":"openclaw","messages":[{"role":"user","content":"<recognized question>"}]}`.
    - The `model` value is **always** `"openclaw"`, whatever `/v1/models` returned.
- Response must be **HTTP 200, `Content-Type: application/json`**, with non-empty `choices[0].message.content`.
  - ⚠️ **No streaming:** nothing says SSE (`stream:true` / `text/event-stream`) is read, and the guide insists on `application/json`. Treat it as one blocking reply.
- ✅ **No history and no conversation ID** in requests: "Even App sends only the current message, without chat history or a conversation ID."
  - The adapter must keep one host-side session per connection.
  - Several connections can share one endpoint if each gets its **own token**; the adapter maps token → session.
  - Separate Even chats on the same connection share that session.
- ✅ **No tool calls and no function calling**, only text in and text out. Images, video, audio and files in replies show as `[Image]`, `[Video]`, `[Audio]`, `[File]` (EAI).
- ✅ URL rules:
  - plain HTTP is allowed only to a **LAN IP or Tailscale 100.x IP**;
  - hostnames (including MagicDNS) **must be HTTPS**;
  - **redirects are not followed**;
  - `localhost` means the phone itself (CAG). App strings: `CustomAgentAddressRefused`, `customAgentAddressAllowed`, "Enter a valid agent URL. Use your computer's local IP or Tailscale address."
- ⚠️ **Request timeout:** the strings `Chat request timeout` and `defaultReplyTimeout` exist, but the value is not recoverable from the strings. Assume tens of seconds, not minutes. Long super jobs must ack fast.

### A3. Direct or proxied?
✅ **Direct, phone → your URL.** CAG says:
- "The URL must be reachable from your phone";
- Tailscale must run **on the phone**;
- `localhost` means the phone.

In `dart_files.txt`, the custom-agent code sits under `services/ai_agent/direct/third_party_chat_coordinator.dart`, `service/third_party_chat_service.dart` and `custom_agent_address.dart` (the `even_byoa` package also has `direct_v2/*`).

No `/v2/g/...` agent-proxy endpoint exists in libapp.str. The only chat endpoint is `/v2/g/jarvis/chat`, which is Even's own agent. ✅

- ✅ The app's localized text (Spanish copy in libapp.str) says: "Conversations with third-party agents are never uploaded to the cloud. Your credentials are stored securely and deleted when the agent is removed."
  - The history DB is local (`ai_agent/history/ai_history_database.dart`).
- ⚠️ Analytics events still fire: `byoa_turn_started`, `byoa_reply_shown`, `byoa_sync`, `byoa_connection_lost`, … These are probably metadata only, but unverified.

### A4. ASR (the privacy crux)
- ✅ "Voice input works the same way on G2 and in the App. Even AI sends the recognized conversation to the selected agent" (EAI). The **Custom Agent receives text that Even's ASR already transcribed**, and ASR is the same cloud pipeline as before (Soniox / Qwen / Azure per the earlier audit; strings `AiSonioxAsrSession`, `dual_online_asr_transport.dart`).
- On-device ASR on Android in practice: **no**.
  - ✅ The "X-ASR" engine (`sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en…`, ~134 MB) is **Chinese+English only** and downloaded from a Debug page.
  - ✅ App strings say: "On-device ASR rollout currently supports iOS only. Android can test Soniox only." and "Off by default: on-device ASR stays disabled without permission and Soniox handles everything."
  - ✅ The iOS-only flags `even_ai_ios_local_asr_*` exist.
  - So: no supported on-device path on Android, and nothing for Czech anywhere.
  - ⚠️ "network lost: keep converse running on local ASR" is a fallback, not a choice you can select.

### A5. Rendering and follow-ups
- ✅ Replies show on the glasses "in real time", with **Auto scroll on reply** and a Slow–Fast speed slider. Auto-exit after 10/20/30 s or Never. Text only (EAI).
- ⚠️ Markdown is converted or sanitized (`util/even_ai_markdown.dart`, `ai_text_sanitizer.dart`). Limits: monochrome 576×288 canvas; on-glasses history is limited by glasses memory (EAI). There is no documented hard character limit, so keep replies short and conclusion-first.
- ✅ Follow-ups: with **Continuous listening** on, the glasses go back to listening after each reply, so no new "Hey Even" is needed. "Hey Even" during a reply interrupts it (EAI).
  - Continuity is **your adapter's job**, because only the current message is sent (CAG).
  - "Even AI currently supports one session" per agent, with no session switching (EAI).
- ✅ **No proactive push for Custom Agent.** It is strictly request/response; nothing in CAG lets the agent start a message.
  - ⚠️ A hidden or unreleased **Manus** integration exists (strings: "Paste the webhook address Manus gave you", "Confirming Even can wake this Manus session", `hub_chat.dart`). This suggests webhook/trigger plumbing for some named partners, but it is not exposed for Custom.

### A6. Fit for pi-super
A thin route in pi-super, `POST /v1/chat/completions` (+ `GET /v1/models`), with a **per-connection token mapping to a target**:
- token "super" → push the text into the super meta RPC session;
- token "@8" → PaneChat into tmux window 8 (pi-super's existing direct mode).

Notes:
- **Effort:** about 100–150 LOC. Super already exposes `prompt`; wait for its `final`, or reply early with a short ack if it runs long, then answer status on the next question.
- **Pros:**
  - "Hey Even" hands-free;
  - zero install on the phone beyond Tailscale;
  - fully direct, and Even's servers never see the agent traffic.
- **Cons:**
  - Even cloud ASR always sees the audio;
  - no streaming;
  - unknown timeout;
  - no push ("super tells you when the build is done" is impossible);
  - text-only Q&A UX with no tool/approval visibility;
  - each tmux pi needs its own saved agent;
  - Even's built-in voice commands are lost while it's selected.
- **Auth:** pi-super's passkeys can't be used. The Even app sends only a static bearer. Use a dedicated token scoped to this route, and bind/allow it only on the Tailscale interface.

---

## B. Even Terminal (`@evenrealities/even-terminal` 0.20.1)

### B1. What it is
✅ A Node ≥22.19 host server (`npm i -g @evenrealities/even-terminal; even-terminal`) that bridges the Even app to local coding agents (ET-README).
- Providers in the registry: `codex` (default), `claude`, `hermes`, `opencode`, `pi`, `cursor-desktop`, `openclaw`, `antigravity`.
- ✅ The app has per-agent assets and strings for pi: `terminal_agent_pi`, plus `terminal_agent_pi_dev_update_cmd` / `_nix_update_cmd`.
- ⚠️ Older app versions filtered sessions to providers they recognised, which is why even-terminal-pi presented itself as `claude`. With v2.5.0 and `GET /api/providers`, using id `pi` should be fine.

### B2. Networking and auth
- ✅ Defaults:
  - LAN mode on port 3456, listening on the first private IPv4 plus 127.0.0.1;
  - `--tailscale` binds the address from `tailscale ip -4`;
  - `--interface`, `--host` and `--port` select other addresses;
  - `--expose pinggy|bore|ngrok` starts a **third-party public tunnel** (ET-README "Startup and HTTP"). The app warns: "None of these three tools are Even services. Your session traffic passes through their servers…".
- ✅ **No Even cloud relay in 0.20.1.** The marketing page mentions `even-terminal --cloud`, but **that flag doesn't exist in `dist/main.js`**: only `--tailscale` and `--expose` are present. So traffic goes phone ↔ host directly over LAN or Tailscale.
  - ⚠️ `/v2/g/unbind_terminal` exists among the app's endpoints. Its meaning is unclear, and it may refer to account binding of a host.
- ✅ Auth: a 256-bit random token (64 hex chars) stored in `~/.even-terminal/token`. Send it as `Authorization: Bearer <t>` or `?token=<t>` (for EventSource). The header wins over the query.
  - `/` and `/health` need no auth.
  - Failures return 401 `{"error":{"code":"auth_failed",…}}` + `WWW-Authenticate: Bearer`.
- ✅ The pairing QR is just `http://<ip>:<port>/?token=<t>[&name=<display>]` (`formatPairing` in main.js). After scanning, the app calls `/api/providers`, the user picks a default agent in Host setup, then taps **Probe**. Manual entry of URL + token also works (app strings).

### B3. REST/SSE contract (rebuilt from `createApiRouter` in main.js)
✅ The whole contract below is from main.js.

Conventions:
- Every request may carry `provider` (in the body for POST, in the query for GET); if omitted, the configured default is used.
- POSTs require `Content-Type: application/json` (otherwise 415), with a 1 MiB body limit.
- Errors are `{"error": "<msg>", "sessionId"?}` with codes 400/404/409/503.

Endpoints:

| Request | Response |
|---|---|
| `GET /api/providers` | `{providers:[{id,displayName}], extra:{expose:"off"\|"tailscale"\|…}}` |
| `GET /api/info?provider=` | `{account:{}, model, version, provider, extra:{expose}}` |
| `POST /api/prompt {provider,text,sessionId?,cwd?}` | **202** `{ok:true, sessionId, provider}` (creates a session if `sessionId` is absent) |
| `POST /api/interrupt {provider,sessionId}` | `{ok:true}` |
| `POST /api/permission-response {provider,sessionId,decision,requestId?}` | `decision` ∈ offered `options[].key` (`allow`/`allowAlways`/`deny`) |
| `POST /api/question-response {provider,sessionId,answer,requestId?}` | `answer` is a JSON string `{"<question>":"<label>"}` or `"skip"` |
| `GET /api/status?sessionId&provider` | `{state:"idle"\|"busy"\|"awaiting", provider, readOnly?}` |
| `GET /api/sessions?provider&cwd&limit(≤1000, default 10)` | `{sessions:[{id,title,timestamp(ISO),cwd,provider,status}]}` newest first |
| `GET /api/sessions/:id/history?limit≤10` | `{history:[…last ≤10 user/assistant text entries]}`; on failure still 200 `{history:[],error}` |
| `GET /api/messages?sessionId&after=N` | `{messages:[…], ...status}` |
| `GET /api/events?sessionId&provider&needReplay=true\|false` | SSE stream for one session |

SSE stream details:
- Sends `:ok\n\n` first.
- Each message is `id: N\ndata: <json without id>\n\n`.
- `:heartbeat\n\n` every 15 s.
- Headers: `Content-Type: text/event-stream`, `Cache-Control: no-store`.
- Per-session log of 500 messages; the active turn and any unanswered permission/question are pinned.

Message types (the app's rendering contract):
- `user_prompt{text}`
- `status{state:"busy"|"idle"|"think_start"|"think_end"|"text_start"|"text_end", sessionId, provider}`
- `text_delta{text}`
- `tool_start{toolId,name,summary?,detail?}`
- `tool_end{toolId,name,summary(≤200–300 chars),detail:{input,output}}`
- `permission_request{requestId,toolName,description,detail,toolUseId,options:[{key,text}]}`, answered by `permission_result{requestId,toolName,summary,decision:"allowed"|"always"|"denied"|"resolved"}`
- `user_question{requestId,toolUseId,questions:[{question,header,multiSelect,allowFreeText,options:[{label,description}]}]}`, answered by `question_answer{requestId,answers:{q:a}}`
- `error{message}`
- `result{success,text,sessionId,provider,durationMs,…}`
- Also emitted by other adapters / even-better: `notification{title,message}`, `running_stats`, `task_progress{completed,total,current}`.

Field behaviour (even-better `docs/PROTOCOL.md`, ⚠️ observed logs rather than spec):
- the app **never** uses `Last-Event-ID`, never sends `needReplay=true` on reconnect, and never polls `/messages`, so events lost during a gap stay lost;
- push a `status` snapshot on connect, or an idle session may look stuck;
- a half-open socket (phone leaves Wi-Fi) can freeze a glasses session until the app notices;
- `retry: 2000` helps.

### B4. Glasses UX
- ✅ Product page:
  - "enable Terminal Mode in Settings, then scan the QR code";
  - session status on the glasses (running/blocked/waiting across sessions);
  - "Approve simple actions with a ring tap; tap and hold to record a quick voice instruction".
- ✅ App strings:
  - "Create new sessions on the glasses. Start an input or stop a response with a long-press. Or use Tap then long-press to open an advanced options menu."
  - "Select a session to start", "Switch session", "New session".
  - A long-press can be bound to **Open Terminal** (Gesture Customization article).
- ✅ Speech language is a separate Terminal setting (`terminal.settings.speech_language`). The ASR code paths are `terminal_asr_service.dart` and `terminal_asr_engine_policy.dart`.
  - ⚠️ Voice still runs through Even's cloud ASR (Soniox). On Android there is no local option, as in A4. The host receives only text in `POST /api/prompt`.
- ✅ Display pipeline: `terminal_markdown_plain_text_converter.dart`, `terminal_emoji_filter.dart`, `text_flow_control.dart`. So markdown is converted to plain text and emoji are stripped.
  - Tools appear as labelled one-line bubbles (summary ≤300 chars).
  - Permissions appear as an Allow / Allow always / Deny menu.
  - Questions appear as an option menu. Free text works only if `allowFreeText`. ET-README notes the app and firmware still need UI work for free-form answers.
- ✅ Approval timeouts are 60 s, questions 120 s (ET-README). For pi, all interactions are capped at 60 s, then denied (main.js `PiInteractions`).

### B5. How the official `pi` provider drives pi
✅ All from main.js `startPi`, `PiSession`, `PiHandlers` and the permission extension.

Spawning:
- Each **loaded** session spawns **its own** child process: `pi --mode rpc --no-approve --extension <tmp>/permissions.mjs --session-dir <dir> (--session <file> | --session-id <uuid>)`, with cwd = the saved session cwd.
- It needs pi ≥1.4.0, because it relies on `prompt` → `disposition` and the `agent_settled` event. Local pi is 1.10.0 ✓.
- The process is reclaimed after 30 s idle, then resumed from the JSONL file on the next prompt.

What it does **not** do:
- It **never attaches to a running pi**. ET-README: "There is no native `even-terminal pi` attachment command or live TUI synchronization" and "Do not run the same saved session simultaneously in Pi's standalone TUI and the backend".
- `GET /api/sessions` *lists* every session under `~/.pi/agent/sessions`, including the ones live in tmux. Resuming one of those would create two writers on the same JSONL.

Event mapping:

| pi RPC | even-terminal message |
|---|---|
| `message_update.text_delta` | `text_delta` |
| thinking | `status think_start/end` |
| `tool_execution_start/end` | `tool_start/end` |
| `message_end` (assistant) | final text into `result` |
| `extension_ui_request` (select/confirm/input/editor) | `user_question` |

Permissions:
- The **hard-coded permission extension gates every tool except read/grep/find/ls** with Allow / Allow always / Deny on the glasses, with a 60 s timeout that ends in deny.
- "Allow always" lasts only for the life of the process, which is reclaimed after 30 s idle.
- There is no config switch to turn it off.

### B6. Feasibility

**(i) Run even-terminal unchanged with `provider pi`.** Works today, about 10 minutes of setup:

```sh
npm i -g @evenrealities/even-terminal
even-terminal --tailscale
even-terminal config provider pi
```

What you get is **a separate, headless pi per glasses session**. These sessions don't appear in tmux, so pi-super, super and the desktop can't see them. That is the opposite of the "my existing tmux pis" model.

Drawbacks:
- **every** bash/edit/write needs a glasses tap within 60 s, or it is denied;
- super is not reachable at all;
- resuming a session from the list that is live in a tmux pane is unsafe (two writers).

Fine as a sandbox, a poor fit for pi-super.

Partial hack: point `EVEN_TERMINAL_PI_EXECUTABLE` at a wrapper script. It could run super's own `pi --mode rpc -e super-meta.ts`, so a glasses session becomes a fresh super-like agent with tmux tools. ⚠️ But that is a *second* super, not the one pi-super's phone chat/voice talks to, and the forced permission gate still applies.

**(ii) pi-super implements the even-terminal API.** Recommended, and feasible with moderate effort.

Precedent: `pawaca/even-better` does exactly this for herdr/cmux panes running claude/codex. It mirrors, never spawns: reads the transcript JSONL and types into the pane. `even-terminal-pi` and even-better both confirm the stock app accepts third-party hosts that speak the protocol, with no fork.

pi-super already has the hard parts:
- `PaneChat` (server/pane-chat.ts) tails a tmux pi's session JSONL along the active branch and types prompts into the pane by bracketed paste, with a foreground-process guard;
- the meta RPC client for super.

Sketch, served on a separate port bound to the Tailscale IP:
- `GET /api/providers` → `[{id:"pi",displayName:"Pi"}]`. Keep one recognised id; super becomes a session rather than a provider.
- `GET /api/sessions?provider=pi` → `super` first, then one entry per tmux pane running pi.
  - `id` = a stable pane key (e.g. `%42`) or the pi session UUID;
  - `title` = the window name/pane title (pi-super already shows these);
  - `cwd`, `timestamp` = last JSONL write, `status` = busy/idle.
- `POST /api/prompt`:
  - `sessionId=super` → meta prompt;
  - `sessionId=<pane>` → PaneChat send. If busy, queue it as steering, as at the desk.
  - Without `sessionId` ("New session" on the glasses) → `tmux_open` a new window with pi in `cwd`, or route to super. Return 202 `{ok,sessionId,provider:"pi"}`.
- `GET /api/events` produces SSE from:
  - super: RPC events, same mapping as `PiSession`, including real token `text_delta`;
  - panes: JSONL entries. Text arrives per completed message rather than per token, which is acceptable. Map assistant text → `text_delta`, toolCall/toolResult → `tool_start`/`tool_end`, turn end → `result` + `status idle`, and push a `status` snapshot on connect.
- `POST /api/interrupt` → Escape into the pane / super `abort`.
- `history`, `status`, `messages` and `info` are trivial from existing state.
- Permissions/questions: tmux pis normally run without approval gates, so return 409.
  - Optional: surface super's `speak()` updates as `notification`. ⚠️ This shows on the glasses only while that session is open.
  - Optional later: scrape pi extension dialogs from the pane, as even-better does.

Notes:
- **Auth:** a dedicated static bearer token (the Even app can't do WebAuthn). This grants shell-equivalent power, so bind only to the tailnet and keep it separate from pi-super's passkey sessions.
- **Effort:** about 500–800 LOC TS plus tests.
- **Risk:** the contract is undocumented. Even changes it regularly (0.8 → 0.20 in a few months) and app updates could add requirements. even-better's `PROTOCOL.md` and the official main.js are the reference to diff on each app update.

Privacy:
- the host ↔ phone hop is direct (LAN/Tailscale);
- voice → text still goes through **Even's cloud ASR** (⚠️ Soniox);
- the agent's output reaches the phone/glasses only via the Even app, ⚠️ locally (no upload path found for Terminal content). Terminal analytics events exist (`terminal_prompt_analytics_tracker.dart`, `terminal_voice_input_submitted`); their payloads are unknown.

### B7. Comparison for pi-super

| | Custom Agent (A) | even-terminal unchanged (B-i) | pi-super speaks ET API (B-ii) |
|---|---|---|---|
| Talks to *existing* tmux pis / super | yes (via adapter, 1 agent per target) | **no** (spawns its own pi) | **yes** (session list = super + panes) |
| Trigger | "Hey Even" / hold | open Terminal (long-press), hold to talk | same as B-i |
| Streaming / tools / status on glasses | no / no / no | yes / yes / yes | yes (per-message for panes) / yes / yes |
| Approvals | n/a | forced on every write tool | none (or opt-in) |
| Push / proactive | no | only into an open session's stream | only into an open session's stream |
| Even cloud sees | ASR audio + transcript | ASR audio + transcript | ASR audio + transcript |
| Agent traffic via Even cloud | no ✅ | no ✅ | no ✅ |
| Effort | ~0.5 day | ~10 min | ~2–4 days |

**Recommendation:** do **B-ii** as the main glasses front-end, since it matches pi-super's mirror-don't-spawn philosophy and has an existing precedent in even-better. Add **A** as a cheap extra so "Hey Even, ask super …" works hands-free from anywhere. Neither avoids Even's cloud ASR on Android. Avoiding it needs a different path, such as an Even Hub plugin with its own audio pipeline (cf. the PADD-G2 mention in the even-terminal-pi README), which is out of scope here.
