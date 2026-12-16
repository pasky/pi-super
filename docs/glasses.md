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

## v1: the pi-super plugin (built, surface C)

[`glasses/`](../glasses) is an Even Hub plugin, `dev.pasky.pisuper`. It makes a voice call
with super, heard through the **glasses mic**, and shows the conversation on the glasses.
The call is the PWA's own `src/client/voice.ts` (WebRTC to gpt-live, the offer proxied by
pi-super, the work delegated to super), imported rather than copied. The only differences
are where the microphone and the credential come from. Replies play from the phone (or
whatever it is connected to).

**The installed plugin is only a loader** (`glasses/shell/index.html`). On every launch it fetches
the app, page and code, from the pi-super server at `/glasses/`. `npm run build` builds it into
`dist/glasses`, and the server serves it with CORS `*`: it is code, no secrets, like the app bundle
a login page gets. So the glasses app updates with the server: rebuild and restart, then reopen the
plugin. Only a change to the loader itself or to `app.json` (permissions, whitelist) needs a new
Even Hub build and a reinstall.

**Install**
1. Server: a current pi-super, built with `npm run build` (which also builds the glasses app).
2. `pi-super --glasses` prints the token. It is the same token as the Custom Agent's (A),
   so an existing one is printed again, not replaced. `--glasses-off` revokes both.
3. Accept the beta-tester invitation email from Even Realities. Then in the Even app:
   **Me → Beta tester → pi-super → Install**, and allow the microphone.
4. Open pi-super (glasses menu or the app). On the phone page, paste the token, leave the
   server at `https://machine.taila84aa1.ts.net`, and press **Save and reconnect**. The token
   is kept with `bridge.setLocalStorage` and is not in the package. The phone needs
   Tailscale on.
5. Optional: make pi-super the glasses' long-press action (Settings → Gesture
   Customization).

**Gestures (glasses or ring)**
- **Long press**: start the call, or hang up.
- **Tap**: hush (super stops talking; the same as the app's hush button).
- **Double tap**: exit at once (`shutDownPageContainer(0)`). Even's store review would demand the confirmation dialog (`1`), but this is a private beta.

The phone page has the same Call/Hush buttons, the server and token fields, and a
diagnostics block: mic frames/s, restarts, the socket, the call, and whether reply audio plays.

**The glasses screen.** The first line is the call (`● LIVE`, `◌ calling`, `○ hold to call`,
`✕ error`), plus `super working` / the running tool, or `server …` when the socket is down.
Below it is the newest of the conversation that fits ten lines:
- `you:` what the call heard;
- `>` super's spoken ack/final;
- `~` its spoken status;
- `super:` its written reply.

A written reply replaces the closing spoken line of the same turn. An entry too long for
the screen shows its end. The screen is redrawn at most every 150 ms.

**Server side.** The glasses token opens a door of its own, next to the Custom Agent's
`/v1/*`:
- `GET /api/glasses/voice/config` and `POST /api/glasses/voice/offer` take only
  `Authorization: Bearer`, never a cookie. They send `Access-Control-Allow-Origin: *` and
  answer the OPTIONS preflight. `?target=` (direct mode) and `?mode=dictation` are refused.
- `/ws/glasses` is super's chat socket. The token rides in the subprotocol list
  (`pi-super-glasses`, `bearer.<token>`), because a browser cannot set headers on a WebSocket.
  On it the plugin may only `prompt` super (text only), `abort`, log voice transcripts and
  `ping`. Direct mode, `/new`, start/stop, and being the screen `client_show` moves are all
  refused.
- The terminal, panes, files, uploads, `/api/state` and the app's own routes stay behind
  the passkey. `tests/unit.test.mjs` checks this.
- `--glasses-off` closes the door, and open glasses sockets within 15 s.
- The journal logs the plugin's `Origin`, which Even does not document.

**Robustness.**
- The chat socket reconnects with backoff and pings every 20 s; one silent for 30 s is
  dropped and redialled. Prompts said while it is down are queued.
- The glasses mic is reopened when no PCM arrives for 3 s during a call.
- The voice call has voice.ts's own ICE-disconnect grace and redial.

**On pasky's G2 (2026-12-16):** calls connect, and the glasses mic reaches gpt-live through
WebRTC inside the Even WebView. Reply audio plays from the phone ("reply: playing"). Super's replies show on the
glasses. **"Only my voice" is what makes it work with the phone on loudspeaker.** With it off,
super's own voice and background noise reach the call, and nothing the user says gets through.
With it on, about 80% of the frames were tagged "other" and the call worked. A call takes
about a second to open, most likely the SDP round trip to OpenAI and the ICE connect.

**Tested (no hardware):**
- unit tests: token scoping, PCM decoding and scheduling into the stream, socket reconnect,
  screen fitting;
- `node tests/glasses-e2e.mjs`: the real plugin in headless Chrome on a separate origin,
  against a throwaway `--auth passkey --glasses` server, with real gpt-live and real super.
  A fake Even bridge (`tests/lib/fake-even-sdk.js`) feeds piper-spoken PCM exactly as the
  glasses do (1600 B every 50 ms) and presses the buttons. The call hears the question from
  the PCM, super's answer reaches the glasses screen, and hush, a stalled-mic restart,
  hang-up and exit all work.

**Known gaps, untested on the hardware:**
- **Echo.** The glasses mic has no echo cancellation against the phone's loudspeaker. Keep
  "only my voice" on. It is off by default; it should probably be on.
- A whole call with the phone locked (the lock test only covered the mic and socket).
- The network whitelist in `app.json` and the loader's default server name only
  `machine.taila84aa1.ts.net`. Another server needs a rebuilt package.
- Long replies show only their end; there is no paging yet (OcuClaw-style pacing).
- No window list inside the plugin, no pushes, no wake word: the plugin is the call and the
  conversation; the [Dashboard widget](#the-dashboard-widget) is the glanceable agent list.
- With a placeholder icon, it stays a private beta.

### The Dashboard widget

Since 0.3.0 the package also carries an Even Hub **widget** (`glasses/shell/widget/`): a
Dashboard card saying which pi agents are working and which are waiting for you, without
opening anything. It needs Even app 2.5.0+.

**What it shows.**
- **Card** (352×288, ten lines):
  - `★ name age: what` for each agent that is **done**, newest first;
  - `● name age: what` for each one **working**;
  - a last line with `○ N idle`, and `+N★ +N●` for what did not fit.
  Done agents come first and get at least half the room, so one or two of them always show.
  When lines are left over, an agent's line carries on to a second, indented line.
- **Expanded** (576×288): a header `★ N waiting   ● N working   ○ N idle`, then the same
  list with more of each line, and `… and N more` when it does not all fit.
- **Names and what.** The *name* is the tmux window name, minus a side agent's `agent-`
  prefix. A window called just `pi` or after its shell is named after the directory in pi's
  title, or else its cwd. The *what* is the session summary from pi's pane title
  (`π - <summary> - <dir>`), the same one the app's drawer shows. The *age* is the time
  since the state last changed.
- Lines are cut to the glasses font's real widths with Even's `@evenrealities/pretext`,
  so none wraps. Only glyphs in the font are used (`✓` is not in it).

**The state rule.** The widget invents no state. It reads the `@agent_state` / `@agent_since`
window options that `~/.pi/agent/extensions/tmux-agent-state.ts` publishes, the same ones
behind the drawer's badges and `tmux-switch`:
- `working`: a turn is running.
- `done`: the pi finished its turn (including a turn that ended with a question) and nobody
  has visited the window since. The `tmux-agent-seen` session-window-changed hook turns it
  into `idle` on a visit, from the desktop or from pi-super. A done agent stays listed
  however old it is, because it is still waiting for you.
- `idle`: only counted.
- A window with no published state (a shell, mutt, a pi without the extension) is left out.

All real tmux sessions are read (pi-super's own mirror sessions are skipped), each window
once, like super's `tmux_windows`. Super itself is not listed.

**Server side.** `POST /api/glasses/widget` is on the glasses token door. The Even app
fetches it natively (no CORS, no custom headers), about every 60 s while the widget is on
the Dashboard:
- The token goes in the **JSON body**, `{"token": "…"}`, so it stays out of URLs and logs.
  The manifest maps it from the plugin's `bridge.setLocalStorage("token")` (manifest
  `config.token.source.localStorage`), so saving the token in the plugin is the whole setup.
- A bearer header works too. `?token=` in the URL never does.
- The same rules as the other glasses routes apply: 404 while `--glasses` is off, failures
  share the glasses throttle, and the body is capped at 4 KB.
- It returns four display-ready strings, `card_top`, `card_bottom`, `exp_top` and
  `exp_bottom`, mapped one-to-one through `responseMap`/`bindings`.
- Each view is two stacked 5-line containers, because a text container takes at most
  512 bytes of refreshed text. Lines are capped at 100 bytes, so a container never goes
  over.
- It reveals window names and pane titles, nothing more. The same token can already ask
  super anything.

**Adding it.** Install or update pi-super 0.3.0 from the beta channel and save the token in the
plugin as before. Then, in the Even app's **Dashboard settings → Add widget**, pick pi-super.
Without a saved token the widget shows "needs setup". Tapping it on the glasses only expands
it; widgets have no custom actions.

**Tested:**
- unit tests: the classification (state, names, what, order, idle count), the line and byte
  budgets under a crowd of long multibyte titles, and the endpoint's token scoping and
  throttle;
- `evenhub pack` validates the widget files.

**Untested on the hardware:** how the card actually looks on the Dashboard (margins, whether
all ten lines show), and whether the Even app's POST mapping delivers the token. The Portal
accepted the POST form on upload (0.3.0, promoted to beta 2026-12-16), although the docs
recommend GET. If the app's POST fails, switch the manifest to `GET` with `query` and accept
`?token=` on this one route.

**Releasing a new loader** (only for `shell/`, the widget included, or `app.json` changes; the app itself ships with
the server). Bump `version` in `glasses/app.json`. Then, in `glasses/`, run
`npm install && npm run pack` and
`npx evenhub upload pisuper-glasses.ehpk -m "<changes>"`, then
`npx evenhub promote <version> --to beta`. The CLI there is logged in as pasky.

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
- **Mic → pi-super.** The long-press gesture opens the plugin listening; inside it, long-press is push-to-talk (later: our own wake word).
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
- ✅ (v1) A **device token** auth path, because the Even WebView can't do passkeys. Same idea as the glasses token.
- ✅ (v1) CORS for the plugin origin.
- A glasses WebSocket: mic PCM up; a compact super/pane event stream down (reply text chunked for 2000-char text boxes, window states, pushes with ack and replay).
- The glasses prompt section (done for A) reused for plugin turns.
