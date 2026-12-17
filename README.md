# pi-super

<p align="center">
  <a href="https://www.youtube.com/watch?v=DZaAFADoF1M">
    <img src="docs/ironman.jpg" width="720" alt="Iron Man at his terminal rig — click to watch">
  </a><br>
  <em>Did you know Iron Man's Jarvis is just a GPT-Live hooked to a tmux with a bunch
  of Pi sessions? (Robots and holograms not included in this package.)</em><br>
</p>

---

pi-super takes the tmux session already running on your dev box — the one full
of `pi` agents, shells and editors — and puts the whole thing on your phone,
while on the tmux side you do not need to change anything at all. Your desktop
keeps showing exactly what it always showed; your phone just gets a seat at the
table too.

And because you're not always in a typing mood on your phone, there's *super*, the meta
agent — an agent whose job is your other agents, that you talk with using your
voice just like you'd talk with the ChatGPT app. It can peek into every window
and act for you while you are driving, cooking or hiking. It isn't just
a speech-to-text-to-speech but a voice-controlled full-duplex agent — it
inspects Pi sessions (and anything else, really), it steers, it reports and
summarizes back.

* **Nothing changes.** pi-super attaches to your running tmux server, never replaces it.
  Your desktop client keeps working at the same time, on the same windows.
* **A real terminal, not an approximation.** A real PTY carrying real bytes: every key,
  every TUI, copy-mode, `vim`, `mutt`, `pi` all behave exactly as they do at your desk.
* **Built for mobile.** Window tabs, a reader mode that reflows a 200-column agent
  session to phone width, a key ribbon, a prompt composer (dictation also uses GPT-Live-based high quality STT), image paste,
  and a tap on any path in the output to open that file — screenshots and plots included.

---

<p>
  <img src="docs/screenshots/terminal.jpg" width="32%" alt="Terminal view: a live pi session, key ribbon and prompt composer">
  <img src="docs/screenshots/windows.jpg" width="32%" alt="Window list: pane titles say what each agent is doing">
  <img src="docs/screenshots/super-call.jpg" width="32%" alt="On a call with super: transcript plus mute, hush, hang up">
</p>

*Your tmux, live — the window list where pane titles say what each agent is up to — and
mid-call with super.*

---

Where things stand: terminal, chat and voice all work today — voice runs on
your Codex login (gpt-live) and can fall back to the browser's own speech
engine (but you'd be missing a lot).

The voice experience is full-duplex and async-first, already feeling just like
the new GPT-Live-based ChatGPT voice. In a plain browser it is still *media* as
far as the phone is concerned — hands-free devices and a locked screen need the
thin Android wrapper in `android/`, which puts voice mode inside a real
self-managed Telecom call (see [docs/android.md](docs/android.md)).

## Driving, or delegating

Two ways to work:

* **Drive it yourself — the terminal** (📖 toggles raw ↔ reader). Your tmux, one tab per
  window, real keys into a real PTY. (Oh, and PgUp/PgDn in Pi actually scroll!) Swipe
  left/right to walk the windows and up/down to page through the terminal; drag windows by
  the ⠿ grip in the list to reorder (it asks first) — that moves them in tmux, for every
  client, and journals what got renumbered (`journalctl --user -u pi-super | grep moved`).
  Tapping a file path an agent printed — in any view — opens the file right there:
  `plot.png` as an image, `src/server/term.ts:88` syntax-highlighted and scrolled to line 88,
  a directory as a listing you can tap your way through (bare names resolve against that
  pane's cwd).
* **Hand it to super — the meta agent** (📞). Opens the chat and places the call in one press.
  Ask for anything on the machine: "what's the status of the muaddib work?", "tell
  it to run the tests", "open the kitchen radio project and find out why it stopped
  working". Super reads panes, sends prompts, opens windows and waits on builds, then
  answers in the chat and out loud.

📞 again returns to the terminal and keeps the call up; hang up (📴) from the call bar. 🎙 *mute*
and 🤫 *hush* (or the headset button) shut super up without ending anything. The bar stays in
the chat after the call ends to carry **/new**, which forgets the conversation and starts a
fresh super session (tap twice — it asks first).

### Deep work: talk to one pi directly

Sometimes the middleman is in the way — you want a long back-and-forth with the agent that
is actually doing the work. Tap 💬 on a pi's row in the window list (≡) and the chat *becomes
that pi's conversation*: its session as chat bubbles, tool calls folded in, what you type goes
straight into its editor (Enter while it works queues it as steering, as at the desk), ■
interrupts it. Call (📞) from there and the voice is that pi's voice: your words go to it, its
replies are told to you for the ear — conclusion first, code and paths left on the screen.
**↩ super** in the bar takes you back.

Nothing about the pi changes: it stays your TUI in its window, usable from the desktop at the
same time. pi-super only reads its session file and types into its pane — and refuses to
type at all once pi is no longer in the foreground there (exited to a shell, suspended).

The session file is found without any setup (the pane's process tree, pi's session-dir rules,
and what is on its screen when several sessions could be it). A pi that publishes its file
as the tmux pane option `@agent_session` is found exactly — e.g. in a global extension:

```ts
const pane = process.env.TMUX_PANE;
pi.on("session_start", (_e, ctx) => {
	const file = ctx.sessionManager.getSessionFile();
	if (pane && file) execFile("tmux", ["set-option", "-p", "-t", pane, "@agent_session", file]);
});
pi.on("session_shutdown", () => pane && execFileSync("tmux", ["set-option", "-pu", "-t", pane, "@agent_session"]));
```

YMMV, but pi-super is best combined with [**pi-side-agents**](https://github.com/pasky/pi-side-agents) that allow seamless
parallel work on multiple prompts in the same project using tmux windows (and
worktrees, handled transparently behind the scenes).

## Simple mode: super for someone who just wants to talk

`pi-super --simple ~/grandma` starts a second, separate instance that is nothing but a
conversation: one big button to call, the conversation in large type, no terminal, no
windows, no typing. Its super works in that one directory only, with its own token, its
own memory and its own tmux server, so it can run next to your own pi-super without either
seeing the other. Phones get in through one-time pairing links (`--pair <name>`), so it
can face the internet. With `--muaddib <profile>` the brain is a sandboxed
[muaddib](https://github.com/pasky/muaddib) instead. See [docs/simple.md](docs/simple.md).

## Quick start

(Honestly, just point your `pi` at this repo and ask it to walk you through a secure setup.)

...anyway:

```bash
npm install -g pi-super              # needs a C++ toolchain for node-pty's native build
pi-super                             # prints an URL with the access token
```

From source instead: `git clone https://github.com/pasky/pi-super`, `npm install`,
`npm run build`, `node dist/server/index.js`.

Open the printed URL on your phone (same LAN / over an ssh tunnel / behind a TLS proxy).
The `?token=…` is exchanged once for an HttpOnly cookie, so subsequent loads are clean;
"Add to home screen" gives you a standalone app.

```
Options:
  -p, --port <n>          Port (default 8722)
  -H, --host <addr>       Bind address (default 127.0.0.1)
  -s, --session <name>    Base tmux session to mirror (default: first non-pi-super session)
  -S/-L <socket>          tmux socket path / name
      --status-line       Keep tmux's own status line inside the terminal view
      --meta-model <m>    Model for the meta agent (default: your pi default)
      --no-meta           Disable the meta agent
      --meta-inherit-extensions   Load your global pi packages into the meta agent too
      --reset-token       Roll the access token
      --url               Print the access URL and exit
      --simple <dir>      Simple mode: voice-only chat, super confined to <dir>
      --muaddib <home>    Simple mode with a muaddib child (that MUADDIB_HOME) as the brain
      --glasses           Print the Custom Agent URL + token for Even G2 glasses; --glasses-off revokes
```

The meta agent runs without your global pi extensions, except those listed in
[pi-amplike](https://github.com/pasky/pi-amplike)'s `amplike.json` `subagent.extensions`,
the same opt-in list amplike subagents use. Put a per-provider system prompt extension
there if you're on an Anthropic subscription: requests led by pi's default prompt are
rejected with 400 "Third-party apps now draw from your extra usage".

Optionally, you can also install a thin Android native app wrapper - it will
give a call-like treatment to the voice chat (it'll keep working with the
screen off and talk through your handsfree).  Ask your Pi to walk you through
the setup.

### Even G2 glasses

`pi-super --glasses` prints a URL and token to paste into the Even app (Even AI → Agent
configuration → Custom agent). "Hey Even, what is the muaddib agent doing?" then goes to
super, and its answer shows on the glasses. Even's own cloud speech recognition hears
the question. A long job answers with what super started, and the result arrives with
your next glasses question. The token is as strong as the app; `--glasses-off` revokes
it. The pi-super Even Hub plugin ([`glasses/`](glasses), v1) is the proper client: a voice
call with super on the glasses' own mic, with the conversation on the display — same token,
see [docs/glasses.md](docs/glasses.md).

### Exposure and passkeys

Terminal access is shell access, so pi-super separates *reachability* from *authorization*.

Reachability: keep the default loopback bind and put a tunnel in front — Tailscale
(`tailscale serve`), `ssh -L`, or a TLS reverse proxy. A VPN makes the box reachable by
every device on your tailnet, which is not the same thing as authorizing them.

Authorization: **enrol a passkey**. Open the app once with the token, menu (≡) → *+
passkey*, and confirm with your phone's fingerprint/screen lock. From then on the bearer
token alone opens nothing — HTTP and WebSocket both demand a passkey session, and a stolen
token or a compromised tailnet device gets 401. It cannot enrol its way back in either:
once a passkey exists, adding another one takes an unlocked session (`--allow-token` opts
out of both rules). Revocation reaches running servers, including the shell sockets they
already handed out — `--remove-passkey` / `--logout` take effect within seconds.

```
--auth auto      token until a passkey is enrolled, then passkey only (default)
--auth token     never require a passkey
--auth passkey   require one even before enrolment (locks you out; for recovery use --auth token)
--allow-token    keep accepting the token alongside passkeys (scripts, CI)
--list-passkeys / --remove-passkey <label> / --logout
--pair <name>    one-time link that signs one device in for a year (simple mode's way in)
```

In the Android wrapper, unlocking happens in a browser and the session is handed back to
the app over a one-time PKCE code: Android only lets an *app* use a passkey for a site
Google's crawler can reach, which a tailnet box is not. See
[docs/android.md](docs/android.md).

Passkeys are bound to the hostname you enrol on (WebAuthn RP ID) and need HTTPS or
localhost, so enrol over the name you will actually use — e.g. your MagicDNS
`machine.tailXXXX.ts.net`, not `localhost`. Sessions live in `~/.pi/super/passkeys.json`
and last 30 days; `--logout` revokes them all.

## How it works

Each browser connection creates its own tmux session **grouped** with the base session
(`tmux new-session -d -s pisuper-xxxx -t 0`). Grouped sessions share the window list and
the processes but keep their own *current window*, so the phone can watch window 8 while
the desktop stays on window 3. On disconnect only that grouped session is killed.

By default the phone **claims** the terminal size: it works at its own geometry, which
resizes the window for every client, desktop included — that's what claiming means, and
it's what you want when the phone is where the work is happening. Uncheck **claim
terminal size** in the drawer to attach with `-f ignore-size` instead: the phone then
observes at the desktop's geometry and never reflows anybody else's terminal, and the
UI scales the view to fit.

Window switching, creation, renaming and killing go out-of-band as plain tmux commands,
not keystroke stuffing. Reader mode is `capture-pane` rendered as selectable DOM text.

## Voice

Voice picks a backend automatically:

| provider | needs | how work gets done |
|---|---|---|
| `codex` | your ChatGPT/Codex login (pi's `auth.json`) | WebRTC to `gpt-live`, `delegation.created` → meta agent, progress via `delegation.context.append` |
| `openai` | `OPENAI_API_KEY` | WebRTC to `gpt-realtime-2.1-mini`, `ask_super` function tool |
| `local` | nothing (Chrome) | browser speech recognition → meta agent → `speechSynthesis` |

The credential never reaches the browser: the phone POSTs its SDP offer to pi-super, which
attaches auth plus the server-side instructions and returns only the answer.

Voice runs on your ChatGPT subscription by default (`codex`, gpt-live). `OPENAI_API_KEY`
is only used when no ChatGPT login is present.

### Call handling

The call is meant to behave like a phone call, within what a browser allows:

* **hush** — the `hush` button, or a headset/steering-wheel play-pause press (via Media
  Session), cuts super off mid-sentence. Interruption is always *deliberate*: we never
  cancel a response just because voice activity was detected, because super talking over
  you is frequently the right thing.
* **redial** — a `disconnected` ICE state gets six seconds to heal itself (tunnels, wifi/5G
  handovers), and a genuine failure redials with backoff up to five times instead of
  dropping the call. A real incoming phone call, which takes the microphone away, is
  survivable this way. The meta agent lives on the server, so super's memory spans the
  gap; only the speech model's own short-term context is lost.
* **stall rescue** — if the agent's turn goes completely silent for three minutes (a
  provider stream that stops delivering while the socket stays open — it happens), the
  server restarts it, tells you out loud, and asks it to pick the request back up after
  checking what it already did. Voice cannot afford a failure mode whose only symptom is
  silence after "checking".
* **an actual call, in the Android app** — in a browser a WebRTC call is *media*: the car
  kit plays it over A2DP with the phone's own mic, music ducks instead of stopping, the
  headset's call button does nothing, and the tab may be suspended with the screen off.
  There is no web API to fix this. The thin WebView wrapper in `android/` loads this very
  PWA and wraps voice mode in a self-managed Telecom call plus a foreground service, which
  is what tells Android to route it as a call — see [docs/android.md](docs/android.md),
  including what has and has not been verified on real hardware. In plain Chrome nothing
  changes.



## Development

The voice call is testable without a human: `npm run test:voice` speaks a synthesized
question into headless Chrome's fake microphone, drives the call over CDP, and checks the
whole loop down to the recorded audio reply (`/tmp/pi-super-voice-out.webm`). It needs
`google-chrome`, `sox`, and piper (`uv tool install piper-tts` plus a voice model in
`/tmp/piper-voices/`).

```bash
npm run build          # tsc (server) + vite (client)
npm run typecheck
node tests/smoke.mjs http://127.0.0.1:8799 "$(cat ~/.pi/super/token)"   # e2e against live tmux
npm run test:voice     # unattended voice call: fake mic + headless Chrome + recorded reply
npm run test:mobile    # Pixel-metrics screenshots + layout checks -> /tmp/pi-super-shots/
npm run test:simple    # simple mode: routes closed, own tmux, the one-button page -> same dir
npm run test:passkey   # full WebAuthn flow via Chrome's virtual authenticator
npm run build:android  # the Android wrapper's debug APK (needs an Android SDK)
node tests/android-call.mjs   # the wrapper on a headless emulator: telecom + fgs checks
```

## Running under systemd (user service)

```sh
cp contrib/pi-super.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now pi-super
journalctl --user -u pi-super -f     # logs
```

The unit starts the server through a login shell so `node` (nvm) and `pi` resolve from
your normal profile. Deploys are `npm run build && systemctl --user restart pi-super`.
