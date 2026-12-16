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
| A | **Even AI "Custom Agent"**: a chat-completions URL set in the Even app | Even's cloud (Soniox/Qwen) ✅; text goes phone → our URL directly, not via Even's backend ✅ | yes | "Hey Even …" / long-press → super, reply as auto-scrolling text; no streaming, history or push | ~150 lines |
| B | **Even Terminal API** implemented by pi-super (Even's native terminal UX) | Even's cloud ⚠️ | yes | Even-designed session picker, streaming text, Allow/Deny on the ring, questions; undocumented contract, changed 0.8→0.20 in months | ~500–800 lines |
| C | **Even Hub plugin**: our web app in the Even app's WebView | **ours**: raw 16 kHz PCM from the glasses mic ✅ | yes | full control of display (text/list/image, in-place updates) and input (tap/double/swipe/long-press start+release, per temple/ring) ✅; WebSocket to pi-super | ~500–800 + ~150 server |
| D | **Enterprise SDK** in pi-super's Android wrapper (Kotlin, beta) | ours ✅ | **no**: one app holds the glasses at a time ✅ | everything, including glasses audio into the existing Telecom call path; we lose Even's notifications, dashboard and nav unless we rebuild them | medium–large; per-serial licence, 3 free |
| E | Direct BLE / Faceclaw custom firmware / MentraOS | ours (Mentra: their cloud) | no | maximal control; BLE range or custom firmware or a foreign stack | inspiration only |

## OcuClaw

OcuClaw is surface **C** plus **A**: an Even Hub app with a Node relay over Tailscale.
Its app is closed source and its host repos have no licence, so use it for ideas only. The ones that fit pi-super:
- **Pacing long text.** The display shows only a few lines. Instead of auto-scrolling at a fixed speed, the screen holds still, then moves on at a sentence end, keeping the last two lines for context.
- **Tap during a reply** = "I'm about to say something": the next utterance is queued as a follow-up.
- **Long-press = push-to-talk.**
- **Pushes that must be seen.** When a pi finishes, the glasses get a message, and it is re-sent after a reconnect until you tap it away. Nothing is lost while the phone was in a tunnel.
- **"Hey Even" hijack.** OcuClaw is also the Custom Agent. When a request comes in while its own app is open on the glasses, it puts the request into its own conversation and answers Even AI with only "Answering in OcuClaw".

(Its permission-approval tricks are left out: pi has no approval prompts.)

Closest open (MIT) relatives: G2C/tmuxor, muxway-glasses-even, g2-crossbar, claude-fleet.
`even-better` (MIT) mirrors existing panes over the Even Terminal API (B).

## "Hey Even" and the plugin
**Launching the plugin:** ✅ since app v2.5.0, an installed Hub plugin can be the custom
**long-press** action on the glasses or the ring (Settings → Gesture Customization, support
article 17948162341391). So "long-press → pi-super is listening" needs no Even AI at all.

**The "Hey Even" wake word** is a different matter. It is detected on the glasses and always opens Even AI, and plugins have no wake-word hook. Two ways around it:
1. **Hijack, as OcuClaw does.** pi-super is the Custom Agent (A, now built). When the plugin is open, the server puts the request into the plugin's session, and Even AI just says "answering in pi-super".
   The price is that the utterance itself has gone through Even's ASR (Soniox). Keep it short: "Hey Even, super", and the plugin takes the mic from there.
2. **Our own wake word inside the plugin.** While the plugin is open it keeps the glasses mic on and spots e.g. "super, …" on our side (in the plugin or on the server).
   Nothing goes to Even. It costs battery, and it means streaming the mic to our server (or running a tiny keyword model in the WebView).

## Recommendation

**v1: C, an Even Hub plugin, with the glasses mic.**
It is the only option that keeps the Even app working (notifications etc.) *and* keeps your voice out of Even's ASR. It is one more thin client of pi-super's server, super and PaneChat.
- **Mic → pi-super.** The long-press gesture opens the plugin listening; inside it, long-press is push-to-talk (later: our own wake word). Glasses PCM goes over a WebSocket.
  Today the phone's mic goes straight from the browser to gpt-live over WebRTC.
  The glasses mic arrives instead as raw sound samples inside the plugin, which runs in the *Even* app, not in our wrapper. That means:
  - The wrapper's phone-call features (headset button, car, real call audio routing) don't apply to glasses voice.
  - If the Even WebView has WebRTC (the lock test reports it), the plugin can talk to gpt-live itself, just like the PWA. Otherwise it sends the samples to the pi-super server, which talks to gpt-live for it.
  - Either way, spoken replies play as ordinary phone audio. The glasses always show the text.
- **Display.** Super's replies, paced. The window list with pane titles and what each pi is doing. Pushes when a pi finishes or wants you.
- **Input.** Tap/swipe to page and pick a window, double tap to hush, ring as a remote.
- Whether it survives a locked phone decides how far this goes; see the hardware tests.

**Done: A, the Custom Agent side door.** `pi-super --glasses` prints a URL and token for Even app → Even AI → Agent configuration → Custom agent.
"Hey Even, what's the muaddib agent doing?" then reaches super from anywhere, with no app open.
- Each utterance becomes a `[glasses]` turn for super. The meta prompt's "Glasses" section asks for short plain text and no `speak`.
- The glasses wait about 30 s and accept nothing pushed later. So after ~24 s the reply is super's first line ("asked the muaddib session to run the tests"), and the real answer comes with the next glasses reply as "Earlier: …".
- Its own token, Bearer only, opens nothing but `/v1/*`. `--glasses-off` revokes it on a running server.
- Even's ASR hears the utterance. The text then goes phone → pi-super directly, not via Even's servers.

**Fallback / endgame: D, the Enterprise SDK in the wrapper.** Move to D if the plugin can't survive a locked phone, or once we rebuild the Even cloud pieces anyway (see privacy.md's inventory).
The glasses mic then feeds the real call, with no Even app or account. Notifications and dashboard become ours to rebuild.

**Skip B.** It brings Even's ASR plus an undocumented, fast-moving contract, and C gives better UX control.

## Hardware tests that decide it (in this order)
1. Does a **beta-channel** Hub plugin (`evenhub pack/upload/promote --to beta`; QR dev builds die on lock ✅) keep the mic and WebSocket alive for 10+ min with the phone locked and the glasses display asleep?
2. Do Even notification pop-ups or Even AI interrupt the plugin's mic?
3. Is WebRTC available in the Even app's WebView, and can web audio start while the phone is locked?
4. Is there a glasses → phone audio-latency budget for push-to-talk (LC3 → PCM in JS)?
5. For D only: how smoothly can the glasses be handed between the Even app and our app?

## Server-side pieces C needs regardless
- A **device token** auth path, because the Even WebView can't do passkeys. Same idea as the glasses token.
- CORS for the plugin origin.
- A glasses WebSocket: mic PCM up; a compact super/pane event stream down (reply text chunked for 2000-char text boxes, window states, pushes with ack and replay).
- The glasses prompt section (done for A) reused for plugin turns.
