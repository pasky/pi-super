# Community agent bridges for Even G2 — OcuClaw deep-dive + landscape survey

Researched 2026-12-16. Clones in `/tmp/g2-agent-options/repos/` (shallow). Repo metadata (stars / last push / license)
for ~55 repos is in `/tmp/g2-agent-options/meta.tsv`. ✅ = checked in code or a primary doc (cited). ⚠️ = inferred.

---

## Part 1 — OcuClaw

### 1.1 What it is, and how mature

- **Product.** OcuClaw is "your OpenClaw or Hermes agent on your Even G2". It is a commercial-grade community product
  from developer **Akelu**, with a site (ocuclaw.com), a Discord and a reddit account (u/OcuClaw). ✅ https://ocuclaw.com,
  reddit r/EvenRealities 1solm1p.
- **Phone/glasses client.** The client is an **Even Hub app**, installed from the store. It is closed source. NOTICE.md
  points at a private monorepo path `composeApp/src/webMain/kotlin/com/akelu/ocuclaw/…`, so it is **Kotlin
  Multiplatform / Compose compiled to web** and runs in the Even app's WebView. ✅ `repos/ocuclaw_ocuclaw/NOTICE.md`.
  In November 2026 it was on Even Hub's Trending list (hinty.eu, ⚠️ secondary source).
- **Host half.** Two public repos, both *generated release artifacts* (one squashed commit per release, PRs closed
  rather than merged). ✅ README of each.
  - `ocuclaw/ocuclaw`: Hermes plugin, Python adapter plus a bundled Node runtime `dist-cjs/`. 12★, pushed 2026-11-19.
    There is **no LICENSE file**.
  - `ocuclaw/ocuclaw-openclaw-plugin`: OpenClaw plugin, npm `ocuclaw` 2.2.1. 3★, about 1.5k downloads per month.
    ✅ `npm view ocuclaw`, api.npmjs.org.
  - **License: none** on either repo or in package.json, so by default all rights are reserved. Read it for ideas; do
    not copy the code.
- **History.** v1 shipped in about March 2026 (npm created 2026-03-30). Then v1.4 (contextual menu, long-press
  push-to-talk), V2 (Hermes, Silent input, Board) and 2.2 (LiveUI V2, on-phone voice, program cards).
  ✅ ocuclaw.com/timeline (saved to `ocuclaw-timeline.md`).
- **Engineering depth.** It is very heavily engineered. PROTOCOL.md is 350 KB, `adapter.py` is 737 KB, and there are
  about 150 runtime modules. It is clearly LLM-assisted, high-ceremony code: each lane has its own contract and canary
  tests.

### 1.2 Integration surface (precise)

```
G2 ──BLE── Even app (Flutter) ── WebView: OcuClaw Even Hub app (closed, Kotlin→web, uses even_hub_sdk)
                                         │ WSS (JSON frames "ocuclaw.*"), relay credential
                                         ▼  over Tailscale Serve TLS-terminated TCP :8444 (OpenClaw) / :8446 (Hermes)
                          OcuClaw relay (Node) ── in-process OpenClaw plugin, or
                                                  Hermes: Python platform adapter spawns Node child,
                                                  NDJSON control link over stdio
                                         ▼
                          OpenClaw gateway / Hermes gateway sessions (conversation hooks, tools, approvals)
```

- **Primary surface: an Even Hub plugin.** The client is a WebView app inside the Even app. It does not use direct BLE
  and does not use Even Terminal. ✅ The README requires "the OcuClaw app from Even Hub". The ports are in the uninstall
  instructions: `tailscale serve --tls-terminated-tcp=8444 off` (openclaw-plugin `package/README.md`) and
  `_PHONE_ROUTE_PORTS` in `even_ai_route.py:28-29`.
- **Hermes link.** The Hermes adapter spawns `node dist-cjs/runtime/hermes-runtime-entry.cjs`. It talks NDJSON over
  stdio, and the child environment is an allowlist that holds no secrets. ✅ `PROTOCOL.md:1-40`.
- **Secondary surface: the Even AI custom agent ("Hey Even").** OcuClaw also exposes
  `https://<host>:8443/v1/chat/completions` with a bearer token. You enter it in Even app → Even AI → Agent
  Configuration. ✅ openclaw-plugin `package/CONFIGURATION.md:125-170`, `even_ai_route.py:1-25`.
  - **Routing modes:** `active` (the current session), `background`, `background_new`.
  - **Listen intercept trick:** when the OcuClaw app is open and listening, a "Hey Even" request is injected into
    the OcuClaw session. Even AI only gets the closeout text "Answering in OcuClaw." and the real reply renders in
    OcuClaw's UI. ✅ `dist/even-ai/even-ai-endpoint.js:25-33, 1977-2010`, `runtime/downstream-codec-voice.js`
    (`even-ai-listen-intercepted`).
  - **Privacy caveat:** this path uses **Even's cloud ASR**, because the Even app transcribes before calling the
    agent URL. See the privacy audit.
- **Networking and auth.**
  - **Relay credential.** It is generated on the host at first load, never replaced, and compared in constant time.
    ✅ `CONFIGURATION.md:44-52`, `dist/domain/constant-time-equal.js`.
  - **Pairing.** The default is a 6-digit phone code. It goes through `pair.ocuclaw.com`, a sealed-box mailbox: the
    phone's public key is in it, the mailbox cannot read the note, and it is deleted after 10 minutes. Manual pairing
    (`m`) skips the mailbox. ✅ ocuclaw.com/privacy §7.
  - **Transport.** Tailscale Serve by default. You can bring your own VPN through `phoneAddress wss://…`. Setup
    insists that the name resolves to private ranges only and has a publicly trusted certificate. ✅
    `CONFIGURATION.md:71-116`.
  - **Secrets.** Secrets the agent asks for are typed into a masked box on the phone and go straight to OpenClaw's
    secret store, never through chat. ✅ openclaw README "About this package".
- **No OcuClaw cloud in the data path.** The exceptions are the pairing mailbox, opt-in bug reports, feedback, and
  analytics on the website. ✅ privacy §1-8. You still run *inside the Even app*, though, so Even's general telemetry
  applies. The prior audit says plugin install/use history is logged with no toggle. Does Even sample audio captured by
  a Hub plugin's `audioControl`? ⚠️ Unknown.

### 1.3 Voice input / ASR

OcuClaw has several selectable voice engines:

1. **On-phone engine (the default since 2.2).** The model, about 150 MB, downloads once to the phone. It runs on iPhone
   and Android, and Android uses the GPU when it can. No key and no account are needed. ✅
   - Sources: `skills/ocuclaw-assist/references/fresh-install.md:1086-1098` ("Voice runs on the phone by default (the
     On-phone engine)… downloads its speech model by itself the first time (about 150 MB)") and the timeline ("Settings
     › Voice › Model picks the best one for your language").
   - Which model it is (Whisper, Moonshine, sherpa, …) and the WASM/WebGPU runtime are ⚠️ unknown, because the client
     is closed.
   - Audio comes from the glasses mic through the Hub SDK `audioControl` (16 kHz PCM). ✅ `GLASSES_PCM_SAMPLE_RATE_HZ =
     16_000` in `dist/runtime/realtime-talk-lane.js`.
2. **Soniox (opt-in).** The relay mints a **temporary Soniox key**. The phone then streams directly to Soniox, so the
   long-lived key stays on the host. ✅ `formatSonioxTemporaryKey` in `downstream-codec-voice.js` and
   `CONFIGURATION.md:117-123`.
3. **The agent's own STT (Hermes lane).** The phone uploads the WAV progressively (`ocuclaw.voice.hermes.stt.upload.*`)
   and the relay calls Hermes `stt.transcribe`. On Hermes 0.22+ there are also "live words": the relay tails the
   growing WAV every 50 ms into a streaming STT session (OpenAI `gpt-live-transcribe`, xAI, ElevenLabs) and pushes
   partials to the glasses at most every ~100 ms. Any failure falls back to a single batch transcription. ✅
   `PROTOCOL.md:1012-1100`.
4. **Realtime voice calls (OpenClaw only, off by default).** Glasses PCM goes to the relay and on to OpenClaw's
   realtime voice provider. The realtime model gets an `openclaw_agent_consult` tool that hands questions to the real
   agent; audio plays on the phone. ✅ `realtime-talk-lane.js:1-60, 110-193`, and the timeline ("Voice calls
   (OpenClaw)").
   - **This is architecturally the same as pi-super's gpt-live + super.**
5. **TTS read-aloud on the phone.** Modes are Off, "When I speak" or Always. It uses 37 on-device English voices or the
   agent's speech service. ✅ timeline 2.2.

**Capture UX** ✅ (timeline):
- Long-press is push-to-talk (start and stop). An optional live waveform shows while it records.
- A tap while a reply is still streaming starts a "take" that is sent when the reply ends.
- An interrupted voice input stays available for review.

### 1.4 Output rendering on the glasses

**Book layout.** Each screen is one exchange: your prompt as a heading, then the reply. ✅ timeline.
- Rows you have read dim, so new text stands out.
- A thin edge scrollbar shows position, with an arrow when there are earlier prompts above.
- Scrolling up past your prompt lists every prompt in the session, and you can jump to one.

**"The page holds while you read."** Text does not roll line by line. The page waits, then glides up at a sentence
end and keeps the last two rows on top. **Natural Text Flow** reveals text at a configurable reading speed ("set read
speed to 400"), easing at commas and pausing between sentences. ✅ timeline and /features #11.

**Display markup in the system prompt.** It is invisible to the user and steers pacing and expression:
`<dwell>`, `<skim>`, `<beat/>` (at most 3), `<emoji:X>` from an allowlist, and `<speck:mood/>` for the mascot
"Speck". ✅ `dist/domain/glasses-display-system-prompt.js`.

**Readability prompt.** "Prefer compact paragraphs and complete sentences… avoid tables, code fences, and long
unbroken strings." ✅ `dist/domain/readability-system-prompt.js`.

**LiveUI** is a tool the agent calls (`render_glasses_ui`). ✅ `dist/tools/glasses-ui-limits.js`,
`dist/tools/glasses-ui-tool.js:491-620`.
- **Surface kinds:** reader/pages, list, checklist, question/choose_one, image+caption, and graphics (metric, sparkline,
  bars, gauge, heatstrip, keyvalue, status).
- **Hard limits:** body ≤1000 chars, page ≤600 chars, at most 10 pages, at most 20 items of ≤64 chars, title ≤64
  chars, images ≤288×144.
- **Stack semantics:** `patch` / `replace` / `push`.
- **Interaction window and staleness:** `timeoutMs` (default 90 s, up to 10 min). With `staleAfterMs`, a late tap is
  flagged `stale:true` and must be treated as a re-confirm prompt, not an action.
- **Tap queue modes:** `latest` (pick-one surfaces, where earlier taps count as corrections) or `log` (checklists).
- **Dry run:** `validateOnly` lints a spec without rendering it.
- **Streaming:** the surface fills in while the agent is still streaming. ✅ timeline 2.2.
- **Program cards.** Agent-built mini-apps that can refresh on a cron, call the agent's model, MCP tools or Jev, and be
  saved, pinned or edited by voice. The agent play-tests a card on the glasses itself. ✅ timeline,
  `dist/tools/glasses-ui-program-card-*.js`.
- **Jev.** An optional TypeSafe "System One" fast classifier decides *at send time* whether the reply should be a UI
  or text, so it reaches the glasses sooner. ✅ /features #02.

**Long outputs.** These are handled by paging (as above), Natural Text Flow, the book layout, and "tap on a finished
reply shows the rest". A ring double-tap glides through the reply end to end. The full text is always on the phone.
Frames are size-capped and "never split". ✅ timeline, `PROTOCOL.md` §"Size cap and truncation (never split)".

### 1.5 Input events

✅ timeline, /features, /silentinput.

**Gestures:**
- **Tap:** primary action. Mid-reply it starts a take; on a finished reply it shows the rest.
- **Swipe/scroll:** move or page.
- **Double-tap:** back. On the ring it glides through a reply.
- **Long-press:** push-to-talk.
- **Tap-then-hold:** a contextual menu you can customise.
- **Temple shortcuts:** by default the left temple opens Sessions and the right temple opens LiveUI.
- **R1 ring:** the same gestures.

**Silent input.** You type with the ring or temple, no voice. The alphabet is split into three groups: swipe up
(A–I), tap (J–R) and swipe down (S–Z). After two or three groups the word list narrows. Hold steps down the list every
400 ms, and letting go picks.
- The ranking runs **offline on the phone**: 30k words, 400k bigrams and 300k trigrams. It uses context from the
  message you are replying to and learns your vocabulary.
- The agent can suggest whole replies.
- Example: "I will be there in five minutes" took 11 moves for 7 words.
- ✅ ocuclaw.com/silentinput, `dist/runtime/silent-input-word-tables*.js`, NOTICE.md (word-data provenance).

**Settings by voice.** "turn the clock on" or "set read speed to 400" are applied by the agent. Bigger changes ask you
to confirm on the glasses first. ✅ timeline.

### 1.6 Approvals, "waiting on you", proactive messages

- **Approval cards.** `ocuclaw.approval.request/resolve/resolved` frames. ✅ `downstream-codec-approval.js`.
- **Approval explainer.** A cheap model call writes a **≤120-char plain-English sentence** explaining the command.
  ✅ `dist/runtime/approval-explainer.js:1-50`.
  - It is guarded: a verdict-word regex rejects reassuring explanations ("safe / just / only / harmless …"), and
    obfuscation detection covers eval, base64 -d, `\x..` and `openssl enc`.
  - Commands are classified by risk kind: delete, overwrite, network, privilege, pipe-to-shell. The explanation has to
    mention the risk.
  - Deadline 20 s. Best effort: it never blocks the decision.
  - On Hermes, OcuClaw adds an optional `purpose` argument to the terminal tool schema (via middleware, OcuClaw turns
    only), so the card shows the agent's own reason. ✅ `approval_explain.py:1-25`.
- **"Waiting on you".** Prompts that block an agent on *another* surface (Hermes Desktop, TUI, Discord, OpenClaw
  dashboard: approval, clarify question, sudo password) are listed on the glasses. ✅ `human_input_waiting.py:1-30`.
  - Each appears only after a **15 s grace period**, so ones you answer at your desk never buzz you.
  - Each surface can be muted.
  - You can answer by tap, typing or voice if the answer switch is on.
- **Computer-use approvals** carry a screenshot. ✅ timeline.
- **Proactive results.** Scheduled task results go through a durable push with ack: `ocuclaw.push.message`, then the
  app acks, then the store marks it. **Unacked results are re-sent on the next connect**, and failed runs never pop up.
  ✅ `task_push.py:1-25`.
- **Board moments.** Hermes kanban cards you watch push "needs review" moments, which you approve from the ring.
  ✅ `PROTOCOL.md` §Board moment lane, /features #12.
- **Unread state.** Unread dots appear in the glasses session list, never on the chat you are in. ✅ /features #03.
- **Haptics.** The phone buzzes lightly while tokens stream. ✅ timeline.
- **Presence lane.** Phone connect/disconnect, battery and in-case are pushed as a "doorbell" and then pulled for
  truth. ✅ `PROTOCOL.md:3334-3397`.
- **No Even-native notifications.** OcuClaw does not use the Even 2.5 Widget/`notify` endpoint. ⚠️ No reference found
  in the host code. Pop-ups therefore need the OcuClaw WebView to be alive.

### 1.7 Latency and background operation

- **Latency.** Measures are qualitative ("Hermes shows its first reply on the glasses sooner", "fewer display writes").
  ✅ timeline. What exists in code ✅:
  - `backend-prewarm.js` and `gateway-timing-ledger.js`;
  - the streaming partials described above;
  - a realtime lane bounded by `REALTIME_MAX_INFLIGHT_MS = 3000` and 100 ms output batching;
  - `glasses-backpressure-latch.js` against BLE overload.
  - No end-to-end numbers are published. ⚠️
- **Phone locked or app in background.** OcuClaw lives in the Even Hub WebView, so it gets the platform's guarantees,
  which are weak. Even's own doc says: "**iOS** WKWebView: do not assume JavaScript, timers, or connections keep running
  after background or lock… **Android**: the host process can be reclaimed… `audioControl` capture may be interrupted".
  ✅ `/tmp/g2-agent-options/hub/build_background-lifecycle.md`.
  - OcuClaw's design copes with this: host-side state, task results queued until acked, and pushes replayed on
    reconnect. Whether the client has its own keep-alive is ⚠️ unknown (closed source).
  - Other developers report the WebView being suspended whenever the Even app goes to the background (hrdle
    CHANGELOG 0.2.76) and turns being lost when the phone is pocketed on iOS (cos-glasses-server CHANGELOG 6.29.0). ✅

### 1.8 Ideas worth stealing for pi-super

1. **Approval explainer with anti-reassurance guards.** A one-line "what this does", vetted by a risk-kind regex and
   banned verdict words, plus a `purpose` field injected into bash tool calls. pi-super's super agent could produce
   the same for pi's tool prompts.
2. **"Waiting on you" with a 15 s grace period.** Only surface a blocked pi session if you have not dealt with it at
   the desk. This maps directly onto pi-super's tmux pane-state detection.
3. **Stale-tap semantics.** A tap older than `staleAfterMs` is a re-confirm, never an action. `latest` vs `log` tap
   queues per surface.
4. **Durable push with ack and replay on reconnect.** This is the right model for a WebView that gets suspended.
5. **Reading ergonomics.** The page holds and then glides at a sentence end, keeping two rows of context. Read rows
   dim, there is an edge scrollbar, a prompt index sits above, and reveal speed is a WPM setting. Tap-to-reveal-rest
   and double-tap-glide.
6. **Paced-reveal markup** (`<beat/>`, `<dwell>`, `<skim>`) as an optional system-prompt fragment for the glasses
   channel. **Readability prompt:** no tables, no code fences.
7. **Mid-reply tap = queue the next voice take.** Push-to-talk on long-press. Interrupted takes are kept for review.
8. **Temporary-key minting** (Soniox pattern). The host keeps the real ASR key and the phone gets a short-lived
   token. pi-super already uses an equivalent ephemeral-key pattern for WebRTC/gpt-live.
9. **On-device ASR in the WebView by default.** About 150 MB, one-time download. This is the privacy-maximal default,
   with no Even cloud ASR and no third party.
10. **Even AI "Hey Even" intercept.** Configure pi-super as the custom agent, but when the pi-super Hub app is open,
    hijack the request into the real UI and reply "Answering in pi-super". You keep the native wake word, at the price
    of Even's cloud ASR.
11. **Agent-controlled settings** ("set read speed to 400"), with on-glasses confirmation for bigger changes.
12. **Silent input** (3-group T9 with a contextual word model) for meetings. It is a big build; reserve it for later.
13. **Realtime-voice-model + consult-tool pattern.** OcuClaw validates the pi-super super-agent design on glasses: PCM
    from the glasses mic goes to the realtime model, and audio comes out of the phone.

---

## Part 2 — Survey of other G2/G1 ↔ agent bridges

The ecosystem is large: the awesome-even-realities-g2 list has about 50 entries in "Coding Agents and Terminals" and
"AI and Agent Integrations". ✅ `/tmp/even-g2-re/pangoleen_awesome-even-realities-g2/README.md:617-720`. They fall into
five integration surfaces.

### A. Even Hub plugin (WebView) + own host backend — the dominant pattern

Glasses mic → `bridge.audioControl(true)` → PCM in the WebView → *own* STT. This bypasses Even's cloud ASR. ✅ That is
the SDK API (`nickustinov_even-g2-notes/docs/device-apis.md:3-8`); whether Even samples the audio is ⚠️ unknown.

| Project | What | ASR path | Maturity | License |
|---|---|---|---|---|
| **OcuClaw** | OpenClaw/Hermes full client (above) | on-phone model / Soniox temp key / host STT / realtime | 12★+3★, very active, about 1.5k npm dl/mo | none (proprietary in effect) |
| **G2C / tmuxor** (`liyiyuian/tmuxor`) | Fleet of Claude Code/Codex sessions in Herdr. List with `! » ○ ●` states, preview pane, read real prompts and replies from **JSONL transcripts**, voice "continue", approve after reading the full command, new session by voice. Idle screen-sleep, wake on finish | glasses PCM → WAV → backend → **OpenAI** whisper-1 / gpt-4o-mini-transcribe, cost shown ✅ `conductor_api.py:414-415,891` | 6★, 2026-10-18, on Even Hub | MIT |
| **muxway-glasses-even** | tmux panes on glasses. Inbox across hosts, "Claude Code lens" reshapes the TUI into 8 lines, fixed-answer buttons, voice reply read back before sending, "brief answer" mode | owner's **whisper.cpp** or an OpenAI-compatible endpoint ✅ `docs/plans/2026-10-24-spoken-replies.md:26,43` | 1★, 2026-12-11, "worn daily" | Apache-2.0 |
| **g2-crossbar** | PSP-XMB menu: Needs-You bell, agents in tmux, key strip (↑↓ Tab Enter Esc 1 2 3 y n ^C), voice Ask (auto-sent after 3 s, tap cancels), "While away" summary when the glasses go back on, ticker, live subtitles | **local whisper.cpp** ✅ README | 2★, 2026-12-10 | MIT |
| **GlanceCode** | Claude/Codex/Gemini in tmux through hooks and transcripts, hold-to-talk | **local whisper.cpp** ✅ README | 5★, 2026-09-21 | MIT |
| **tmux-on-g2** | Stream a tmux pane, double-tap opens the mic, `send-keys` | Whisper-compatible endpoint via a host proxy ✅ README | 4★, 2026-04-19 | MIT |
| **claude-code-g2** (sam-siavoshian) | Headless `claude` stream-json, sessions sidebar, collapsed tool calls `✓ Read(file)` | **OpenAI Whisper** ✅ README | 47★, 2026-11-17 | MIT |
| **claude-fleet** | Every Claude session on one slide. Ring answers. **The phone draws the slide and the glasses show it as an image** (to get fonts and glyphs). Phone voice uses **GPT-Live** | phone page uses OpenAI gpt-live ✅ README:202-225, 242-247 | 1★, 2026-10-23 | MIT |
| **hrdle** | Starts Claude, Codex, pi, Hermes, … from the phone. Answer from the glasses. Even 2.5 **dashboard widget** shows who is waiting. Even AI custom agent becomes the "main" session | "transcribed on your own server" (whisper-large-v3) ✅ README | 5★, 2026-12-16 | MIT |
| **cos-glasses-server** | Mac server around Claude, Codex or Cursor CLI, with meetings, notes, and Kokoro TTS | **local whisper.cpp / parakeet** ✅ README | 5★, 2026-12-08, very active | MIT |
| **hermes-even-hub-app + hermes-evenhub-bridge** | Hermes gateway platform `even_g2`. Append-only `assistant.delta`, `tool.start/end`, session switch, Tailscale wss | **on-device on the host: parakeet (ANE) or faster-whisper tiny** ✅ README | 6★+8★, 2026-12 | MIT |
| **cc-g2** (wmoto-ai) | Approval, deny-with-voice-comment, completion notices for Claude, Codex and Copilot. First decision wins (local PostToolUse auto-resolves the glasses card). **Telegram transport mode** when the hub is unreachable | Groq (default), OpenAI realtime or Soniox ✅ `README.md:143-146` | 33★, 2026-12-15 | MIT |
| **t3-even** | T3 Code inbox over MCP: finished, failed, working, waiting | none (tap answers) | 18★, 2026-10-26 | MIT |
| **g2-claude-remote** | Claude Code Remote-Control sessions, permissions, dictation | Deepgram key ✅ README | 7★, 2026-11-29, on Even Hub | MIT |
| **even-g2-hermes "Alita"** | Hermes through `hermes chat -q`, 5 smart replies | STT pending ✅ README | 5★, 2026-07 | none |
| **even-g2-agentic-app** | Claude + MCP-apps widgets | Deepgram ✅ README | 7★, 2026-03 | MIT |
| **openclaw-g2-hud** | OpenClaw monitoring HUD | WebView `SpeechRecognition` ⚠️ (grep) | 2★, 2026-04 | MIT |
| **Fidget** (hackathon) | Always-listening assistant with no wake word, two-stage "is this for me" models, 2 s "Sending. Swipe to stop." | ElevenLabs on a hosted server ✅ README | 6★, 2026-12-01 | custom |

### B. Even Terminal protocol (Even's official "Terminal Mode" in the Even app plus `@evenrealities/even-terminal` on the host)

Most of these are a *provider* or a protocol re-implementation. The Even app is the renderer and takes the R1 input.
Even Terminal itself is covered by a sibling report. Voice here goes through the Even app's own pipeline: ⚠️ likely
Even cloud ASR, to be verified in the sibling report.

| Project | Notes | ★ / last push / license |
|---|---|---|
| **even-terminal-pi** (lallenlowe) | **pi provider**: spawns `pi --mode rpc`, maps `message_update` / `tool_execution_*` / `extension_ui_request` to even-terminal `text_delta` / `tool_start` / `permission_request` / `user_question`. Warns about pi's LF-only JSONL framing (no `readline`). Mentions a sibling "PADD-G2" pi cockpit on even_hub_sdk (not public) | 7 / 2026-06-16 / none |
| **even-better** | Implements the even-terminal HTTP+SSE protocol but **mirrors existing herdr/cmux panes** (it does not spawn) | 8 / 2026-07-15 / MIT |
| even-terminal-opencode | Presents as `claude` on the wire because the Even app filters providers | 5 / 2026-09 / MIT |
| even-hermes, openclaw-glasses-bridge, omp-terminal (oh-my-pi), even-g2-gsd-bridge (GSD-PI), terminal-mode-console, even-terminal-patch (shared Codex daemon / Claude RC) | Same pattern | 0–4★ |

### C. Even AI "custom agent" endpoint (OpenAI `/v1/chat/completions` + token, set in the Even app)

**How it works:** the user says "Hey Even" or long-presses. **Even's cloud ASR** produces text, and the Even app POSTs
it to your URL. The reply is short text, and the glasses stop waiting after about 30 s. ✅ UniqueBanana78 README
("glasses stop listening for a reply after 30 seconds").

**Projects:**
- `EvenG2-OpenAI-Agent` (3★, MIT)
- `openclaw-even-g2-bridge-skill` (Cloudflare Worker. Long tasks say "Working on it…" and the result goes to Telegram.
  5★, MIT)
- `evenai-anthropic-bridge`, `evenai-gemini-bridge`, `eveng2-agent-poc` (request logger)
- hrdle, cc-g2 "Voice Entry" and OcuClaw's Even AI route

**Use:** a cheap wake-word entry point. It is not private.

### D. Patched Even app

- `cokeeffekt/even-g2-patched` (10★, 2026-06): a Frida-gadget NOP patch so that *every* voice command goes to the
  custom agent instead of Even's intent interception. The ToS forbids reverse engineering. ✅ awesome-list:140.

### E. Direct BLE / Even-app replacement (no Even app, no Even cloud)

| Project | Surface | ASR | Maturity |
|---|---|---|---|
| **open-g2-hub** | Python on Linux, replaces the Even app. Its `even_ai_assistant.py` hooks the glasses wake word, streams LC3 mic audio, and sends it to Claude with tools | **Deepgram** (default) or **local faster-whisper** ✅ `hub/even_ai_assistant.py:1-10,108-111` | 9★, 2026-10-23, MIT |
| **Faceclaw** | Android (plus iOS port) with **custom firmware** (g2flash). Hey-Even assistant with Anthropic, OpenAI, compatible APIs, **OpenClaw**, Hermes or on-device Qwen3-4B. **g2mirror** terminal mirroring and **tmux over SSH** with voice input. Wear OS remote | on-device (moonshine / sherpa-onnx), Whisper server, OpenAI, ElevenLabs or Soniox ✅ README:60-100 plus grep | 148★, 2026-12-14, GPL-3.0 |
| **G2CC** | Android foreground-service BLE bridge plus a PC Node compositor that streams frames. Windowed OS, terminal, Claude Code dispatch. Designed to run with the phone locked | **Parakeet** on the PC ✅ grep and README | 28★, 2026-08, AGPL-3.0 |
| **Work Bench** | Flutter, direct BLE to G2 and R1. Continuous LC3 audio with VAD, delegates to Claude or Codex. Android background best effort | on-device ✅ README | 4★, 2026-12-12, MIT |
| unofficial-even-g2-local-assistant | Flutter desktop BLE, routes through OpenClaw | local Whisper | 8★, 2026-04 |
| **MentraOS** | Open glasses OS with a G2 BLE driver (`G2ConnectionRecovery.kt`). Apps run as cloud mini-apps | MentraOS cloud transcription ⚠️ (Soniox-backed per public docs, not verified here) | 2.5k★, active, Apache-2.0 |
| `littlebotshi/openclaw-glasses` | **G1** + MentraOS + OpenClaw. "Hello" wakes, "Goodbye" sleeps | MentraOS cloud ⚠️ | 30★, 2026-02, MIT |

Off-target but related: `powderly/claude-code-glasses` (RayNeo X2; idea: glyph / one-line "whisper" / decision card /
update card) and `miaoyhcat/codex-glasses` (custom hardware, non-commercial license).

### Cross-cutting observations

- **Nobody mirrors pi-super's full scope** (tmux mirror, a voice meta-agent, and a glasses front-end). The closest are
  claude-fleet, muxway, g2-crossbar and G2C/tmuxor. claude-fleet has the overview slide, a GPT-Live phone voice and
  ring answers. muxway, g2-crossbar and G2C do tmux/herdr pane triage plus voice reply plus approvals.
- **pi-specific prior art:**
  - `even-terminal-pi`: an Even Terminal provider over `pi --mode rpc`.
  - hrdle: lists pi, untested.
  - `omp-terminal`: oh-my-pi.
  - A "PADD-G2" pi cockpit on even_hub_sdk is mentioned but not public.
- **The ASR privacy split:**
  - **Hub-plugin projects** get raw PCM and choose their own STT. Many pick local whisper.cpp or parakeet.
  - **Even Terminal, Even AI custom agent and MentraOS** depend on someone else's cloud ASR.
  - **Direct BLE** (open-g2-hub, Faceclaw, G2CC, Work Bench) removes the Even app entirely.
- **Lock screen.** Hub-plugin apps suspend when the Even app goes to the background, especially on iOS. Robust
  projects therefore keep all state host-side, queue turns with 202 Accepted, and replay on resume. Examples: hrdle,
  cos and OcuClaw. Only direct-BLE Android foreground services (G2CC, Faceclaw, Work Bench) claim true locked-phone
  operation.
- **UX patterns that recur** (and are worth adopting):
  - state glyph legend (`! » ○ ●`)
  - waiting-first ordering
  - read the *full* command before approving
  - first decision wins between desk and glasses
  - "While away" summary on re-wear
  - reading real transcripts (JSONL) instead of screen-scraping
  - per-TUI "lens" reformatting
  - voice transcript read back before sending, with cost shown
  - "brief answer" instruction appended to glasses-originated prompts
  - a phone-rendered image for dense dashboards
  - Even 2.5 dashboard widget plus `notify` polling for proactive alerts without the app open (hrdle)
