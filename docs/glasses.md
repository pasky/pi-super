# Even G2 as a pi-super front end: options (2026-12-16)

The aim is to use the Even Realities G2 HUD glasses with pi-super as the agentic backend.

What the glasses can contribute:
- a mic on your face;
- a glanceable green text display (about 640×350, monochrome, no speaker);
- touch input from the temples and the R1 ring.

Reply audio still has to come out of the phone or earbuds.

Research reports are in [`glasses/`](glasses):
- [`native.md`](glasses/native.md): Custom Agent and Even Terminal, with the contracts recovered from the app and npm.
- [`programmable.md`](glasses/programmable.md): Even Hub plugins, the Enterprise SDK and direct BLE.
- [`community.md`](glasses/community.md): OcuClaw and about 55 existing glasses↔agent bridges.
- [`privacy.md`](glasses/privacy.md): what the stock Even app sends where.

Legend: ✅ means verified in code or official docs. ⚠️ means inferred and not yet tried on hardware.

## The five surfaces

| | Surface | ASR (who hears you) | Even app stays? | What we get | Effort |
|---|---|---|---|---|---|
| A | **Even AI "Custom Agent"**: a chat-completions URL set in the Even app | Even's cloud (Soniox/Qwen) ✅; text goes phone → our URL directly, not via Even's backend ✅ | yes | "Hey Even …" / long-press → super, reply as auto-scrolling text; no streaming, history, push or approvals | ~150 lines |
| B | **Even Terminal API** implemented by pi-super (Even's native terminal UX) | Even's cloud ⚠️ | yes | Even-designed session picker, streaming text, Allow/Deny on the ring, questions; undocumented contract, changed 0.8→0.20 in months | ~500–800 lines |
| C | **Even Hub plugin**: our web app in the Even app's WebView | **ours**: raw 16 kHz PCM from the glasses mic ✅ | yes | full control of display (text/list/image, in-place updates) and input (tap/double/swipe/long-press start+release, per temple/ring) ✅; WebSocket to pi-super | ~500–800 + ~150 server |
| D | **Enterprise SDK** in pi-super's Android wrapper (Kotlin, beta) | ours ✅ | **no**: one app holds the glasses at a time ✅ | everything, including glasses audio into the existing Telecom call path; we lose Even's notifications, dashboard and nav unless we rebuild them | medium–large; per-serial licence, 3 free |
| E | Direct BLE / Faceclaw custom firmware / MentraOS | ours (Mentra: their cloud) | no | maximal control; BLE range or custom firmware or a foreign stack | inspiration only |

## OcuClaw

OcuClaw is surface **C** plus **A**: an Even Hub app with a Node relay over Tailscale.
"Hey Even" requests are hijacked into its session while the app is open.
Its app is closed source and its host repos have no licence, so use it for ideas only. Ideas worth taking (details in `community.md`):
- **Hold-then-glide reading:** a page stays put while you read, then glides at sentence ends keeping two rows; rows you've read dim.
- **A glasses-channel prompt:** no tables or code fences, plus optional pacing tags.
- **Approval explainer:** a cheap model writes ≤120 chars that must name the risk and are rejected if they contain reassuring words ("safe", "just").
- **Stale-tap protection:** a tap older than N seconds only re-confirms, never acts.
- **15 s grace period** before showing an agent that's blocked on another surface.
- **Acknowledged pushes**, replayed on reconnect.
- **Tap during a reply** queues your next voice take.
- **Long-press push-to-talk.**

Closest open (MIT) relatives: G2C/tmuxor, muxway-glasses-even, g2-crossbar, claude-fleet, cc-g2.
`lallenlowe/even-terminal-pi` (no licence) and `even-better` (MIT, which mirrors existing panes over the Even Terminal API) are the B precedents.

## Recommendation

**Primary: C, an Even Hub plugin as a "glasses surface" of pi-super.**
It is the only option that keeps the Even app working (notifications etc.) *and* keeps your voice out of Even's ASR.
It reuses pi-super's server, super and PaneChat; the plugin is just one more thin client.
Build it in two stages:
1. **Display and input only.** Super's live transcript and status, the window list with pane titles, approvals and pushes; tap and ring to page, hush and confirm.
   The call itself stays in the existing Android wrapper, so audio routing, headset buttons and the Telecom call are unchanged.
   The glasses are a second screen for the call you already have.
2. **Glasses mic.** Glasses PCM goes over a WebSocket to pi-super, which feeds it to the voice backend server-side.
   The plugin WebView can't hand audio to the wrapper's call (Android audio is per-UID; see `android.md`). So voice would move from browser WebRTC to a server-side realtime session, with reply audio played either by the plugin (media, not a call) or by the wrapper.
   This stage is gated on a hardware test (below).

**Cheap side door: A, Custom Agent.** It's an evening's work: `GET /v1/models` plus `POST /v1/chat/completions`, with a token mapped to super or to a pane.
That gives "Hey Even, ask super what the muaddib agent is doing" from anywhere, with no app open.
The cost is that Soniox hears that utterance. Keep it opt-in and clearly labelled.

**Fallback / endgame: D, the Enterprise SDK in the wrapper.** Move to D if the plugin can't survive a locked phone, or once we rebuild the Even cloud pieces anyway (see privacy.md's inventory).
The glasses mic then feeds the real call, with no Even app or account. Notifications and dashboard become ours to rebuild.

**Skip B.** It gives Even's ASR plus an undocumented, fast-moving contract, and C gives better UX control.

## Hardware tests that decide it (in this order)
1. Does a **beta-channel** Hub plugin (`evenhub pack/upload/promote --to beta`; QR dev builds die on lock ✅) keep the mic and WebSocket alive for 10+ min with the phone locked and the glasses display asleep?
2. Do Even notification pop-ups or Even AI interrupt the plugin's mic?
3. Is WebRTC available in the Even app's WebView, and can web audio start while the phone is locked?
4. Is there a glasses → phone audio-latency budget for push-to-talk (LC3 → PCM in JS)?
5. For D only: how smoothly can the glasses be handed between the Even app and our app?

## Server-side pieces C needs regardless
- A **device token** auth path. The Even WebView can't do passkeys. Scope it to the glasses' capabilities, same idea as `--pair`.
- CORS for the plugin origin.
- A glasses WebSocket carrying a compact super/pane event stream: status lines, final answers chunked for 2000-char text boxes, approvals, pushes with ack and replay.
- A **glasses-channel prompt variant** for super's text answers (short, no code or tables), separate from the voice prompt.
