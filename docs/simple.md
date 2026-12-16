# Simple mode — a voice-only super for one project

A grandma-friendly front end to the same machinery: a separate pi-super *instance*,
started with `--simple <dir>`, that offers nothing but a conversation.

```sh
pi-super --simple ~/babicka          # → http://127.0.0.1:8723/?token=…
```

## What the user gets

* One screen: the conversation in large type, one big button. Tap it to call, tap it again
  to hang up; while the call is up a second button stops super talking. Nothing else — no
  window tabs, terminal, reader, composer, key ribbon, drawer, image paste or file peek.
* Voice is the only input. The transcript shows what she asked and what super answered
  (the meta agent's `user` and `speak` items, which survive reloads and restarts), plus a
  transient caption of what the call just heard, so she can see she was understood. Tool
  chatter and system lines are not shown; "working on it…" is.
* Everything happens in one fixed directory. super keeps its usual job — it routes work to
  `pi` sessions in tmux windows and reports back — but all of them run in that directory.

## The brain: super in a project, or muaddib

`--simple <dir>` puts super (the pi meta agent, steering pi sessions in tmux) in charge,
confined to one project directory. `--muaddib <home>` puts
[muaddib](https://github.com/pasky/muaddib) in charge instead, and is what the grandma
deployment uses:

```sh
pi-super --muaddib ~/.muaddib-profiles/grandma --muaddib-bin ~/projects/hai/muaddib/dist/app/main.js
```

* pi-super starts `muaddib` as a child with `MUADDIB_HOME=<home>` and talks to it through
  muaddib's **ipc room** (the `child_process` IPC channel; muaddib
  `src/rooms/ipc/monitor.ts`). One fixed arc, `ipc:pi-super#<home's basename>`.
* What muaddib brings is exactly what a non-technical user's assistant needs and super
  does not have: every bit of work runs in a per-arc Gondolin VM sandbox with a persistent
  workspace (her letters and notes live there), long conversations are handled by its
  context management and chronicle, and its arc events make "remind me at nine" an actual
  reminder.
* Every muaddib reply becomes something super *said* (a `speak` item), so the phone, the
  voice call and the transcript work unchanged; muaddib's `done` drives "working on it".
  Replies arrive whole — `responseMaxBytes` in the profile is the only length limit.
  (IRC via irssi-varlink would have worked without touching muaddib, but splits a reply
  into two ~440-byte lines and flattens line breaks: a letter does not survive that.)
* muaddib runs whether or not anyone is on the phone, so its events fire; a reply nobody
  hears is still on the screen. If it crashes it is restarted with backoff; if pi-super
  dies, muaddib exits with it (the IPC channel closes).
* There is no tmux and no project directory: muaddib's VM is the workspace. The prompt,
  models and language live in the profile's `config.json` (an `ipc` room with a
  `botName`, `irc` disabled — it defaults to on).
* pi-super keeps only what it shows (`muaddib-transcript.jsonl` in its state dir);
  muaddib keeps its own history of the arc.

## Why an instance and not a route

The obvious alternative is a `/simple` page served by the main pi-super. It does not work,
for two reasons that are not about code sharing:

1. **The conversation is the product.** One pi-super process owns exactly one meta agent,
   with one session history. Grandma's super must not be pasky's super: different memory,
   different prompt, different scope. Two meta agents in one process would mean threading
   an agent id through every websocket message, the prompt log, the resume logic and the
   watchdog — for no benefit over a second process.
2. **Credentials are per instance.** The main instance's token/passkey is a shell. The
   simple instance gets its own state dir and so its own token, passkeys and meta-session
   store; grandma's phone never holds anything that opens a terminal.

So it is the same binary and the same codebase with a mode flag, not a fork:

| piece | shared | simple-mode specific |
|---|---|---|
| server | `server.ts`, `meta.ts`, `voice.ts`, auth, passkeys, prompt log | routes for terminal/capture/files/upload/dictation answer 404; serves `simple.html` |
| meta agent | `MetaAgent`, `super-meta.ts`, watchdog, resume | `simple-meta-prompt.md`; `cwd` = the project; `tmux_open` defaults into it; no `client_show` |
| voice | `voice.ts` (codex/openai/local), offer proxy, Android wrapper | `simple-voice-prompt.md` |
| client | `meta.ts` (chat socket), `voice.ts`, `auth.ts` (lock screen) | `simple.html` + `simple.ts` + `simple.css` — a second Vite entry |

## Defaults that make a second instance safe to run next to the first

* **port** 8723 (8722 stays the main instance's).
* **state dir** `~/.pi/super/simple/<dirname>-<hash>/` — own token, passkeys, meta
  sessions, prompt log. The hash is of the absolute path: `~/a/work` and `~/b/work` must
  not share a credential or a conversation.
* **cookies** named `pi_super_<hash>` etc. Cookies are scoped to a host, not a port, so
  without this a browser that opens both instances on one host would have each overwrite
  the other's login (and send the full instance's token to the simple one).
* **its own tmux server**: `tmux -L super-<dirname>-<hash>`, with a session named after the
  directory, created (and the tmux server started) by pi-super itself. The meta agent's
  tmux tools only ever see that server, so grandma's super cannot read or type into the
  main tmux — and the main super is not distracted by grandma's windows. To look over its
  shoulder: `tmux -L super-<dirname>-<hash> attach` (`tmux -L` names are in
  `/tmp/tmux-$UID/`).

Port, state dir and tmux can be overridden with the usual `-p`, `--state-dir`, `-S/-L`,
`-s`.

## Language and layout

`--lang cs` (or `PI_SUPER_LANG`) sets the instance's language: every word on the screen,
the pairing screens included (`src/client/simple-strings.ts`, Czech says "ty"), and the
voice's language until the user speaks another — otherwise it greets a Czech grandmother
in English before she has said a word. Without it, the phone's language decides.

The conversation is a chat, anchored at the bottom: the newest words sit right above the
call button and the history scrolls upward.

## Two layers, one text

What she hears passes through two models: the brain (muaddib, or super) answers, and the
realtime voice model (gpt-live) speaks. That has two consequences, both measured on real
calls with `npm run test:call` (Czech speech from piper into a live gpt-live call, real
muaddib behind it):

* **Not every turn reaches the brain on its own.** gpt-live decides what to hand over, and
  answers by reflex what it thinks it knows — "who is the president?", "how are you?", a
  bare "yes". A turn it keeps is missing from the brain's memory for good. The voice prompt
  explains *why* everything goes to the brain (memory, her screen, follow-ups, stale
  knowledge) with examples, which helps; it does not make it reliable — the same prompt
  delegated 2 of 5 turns in one call and 3 of 4 in the next. So pi-super closes the gap
  itself (`forwardEveryTurn` in voice.ts): every turn the call heard that no hand-off
  carried within 2.5 s is forwarded to the brain verbatim, duplicates dropped. With that,
  every turn of every test call reached the brain. Its answer still goes into the call, as
  an update on the last hand-off the voice did open.
* **The voice answers first, so the brain must know what it said.** Left alone, the two
  answered every kept turn twice and differently (on a real call: one fun fact spoken, a
  different one on her screen). So whatever the voice says goes to muaddib as a passive
  line from `voice` (muaddib.ts `relayVoice`, muaddib's ipc `passive` messages): stored in
  her history and steered into the run it belongs to, never answered on its own. A forwarded
  turn waits until the voice has finished its sentence (up to 20 s), and the voice's reply
  is sent right behind it, so muaddib reads her question, then what she was already told,
  before it answers. Its profile prompt says what to do with that: NULL (nothing more is
  said) when the voice's answer was enough, a short correction when it was wrong, and the
  real work (reminders, searches, letters) that the voice cannot do. The voice reading
  muaddib's own answer out is not relayed back.
* **Before the voice's first hand-off of a call, the brain cannot speak.** gpt-live accepts
  updates only on a hand-off it opened, and it does nothing at all before she speaks, so
  there is no way to open one in advance (asking it to hand over "the call has started"
  first was simply ignored). Answers wait for the next hand-off and are then introduced as
  answering something she said earlier. Since the brain now stays silent on what the voice
  already handled, few answers are left to wait.
* **What she hears is not word for word what the brain wrote.** The prompt asks the voice to
  read answers out like a note from a friend — all of it, smoothing allowed — and it mostly
  does; it also adds its own filler. So the screen shows the call as it happened: what she
  said and what the voice said (the call's transcript, recorded by the server as `voice`
  items). The brain's own answer is shown too, in its own colour and labelled as the full
  answer, only where the voice's words cover less than 60% of it; with no call up (a
  reminder arriving while nobody is listening), it is shown as the plain answer. Her words
  as handed to the brain are not shown twice.

**Buttons in a call.** Mute (left) switches her microphone off and back on; muted, the
button turns red and the status line says so, because a forgotten mute looks exactly like
"it can't hear me". "Přestaň" / Stop (right) interrupts the voice mid-sentence — the full
app's *hush*: interruption is always deliberate, never guessed from her voice, since the
voice talking over a cough is often right. A headset's play/pause button does the same.

**Progress notes.** Waiting on the phone in silence is where she would decide it is broken.
For slow work muaddib writes a short status (`agent.progress`, nudged after 8 s in the
grandma profile, whose prompt says that for her one is always worth it before anything
slow, in her language and addressed to her — "Hledám ti spoje, ještě chvilku."). Its ipc
room flags those `interim`: the voice says them (`speakStatus`), and the screen shows a
small grey line that gives way to the answer. Measured: with the stock 20 s and "only when
worth telling", a 36 s timetable lookup produced none; with this, one at 17 s. A long
lookup can still go quiet after that one note, so pi-super has a floor of its own: with a
request in flight and nothing said for 25 s, the voice says "Pořád na tom pracuji, ještě
chvilku." — no model involved, so it cannot be skipped. On a 2-minute timetable lookup the
longest silence she sat through was 29 s.

A small voice picker sits in the top-right corner (gpt-live's voices; remembered per
phone; picking one during a call redials with it — the conversation lives in the brain,
not in the call).

## What else is on the screen, and what survives a restart

With super as the brain, its ordinary text replies are written for a developer reading the
full app's chat ("opened window @3, sent the task"); here they would be noise, so the
simple meta prompt tells super that `speak` is the only thing she sees and hears. (With
muaddib every reply is a `speak`.) Tool calls never show.

The conversation survives restarts: muaddib's (`muaddib-transcript.jsonl`, call
transcript included) or super's session file, `speak` calls included. Two system notes
are shown, retold in plain words, because they are about her: a request that a restart cut
off before it was answered ("please ask me again"), and the brain itself falling over.

An open page has no terminal socket, whose pong is how the full app notices a redeploy; it
pings the chat socket instead, every five minutes and whenever it comes back to the
foreground, and reloads itself — but never during a call.

## Running it

* `contrib/pi-super-simple.service` is the systemd user unit. It sets `KillMode=process`,
  because the instance starts its own tmux server inside the unit's cgroup and the default
  would kill every agent at work on each restart. The post-commit hook restarts it along
  with `pi-super.service`.
* A phone gets in through a **one-time pairing link**, never the bearer token (simple mode
  refuses it, over HTTP and WebSocket alike — the token is a reusable secret in a URL, and
  wherever such a link ends up is a way in for a year):

  ```sh
  node dist/server/index.js --muaddib ~/.muaddib-profiles/grandma --pair grandma-phone
  ```

  prints `<public url>/ABCD-EFGH`: an 8-character code that is the link's path, short
  enough to survive any way of passing it on (a long link read off a wrapping terminal
  never arrived intact) and to be typed or dictated instead — the "Not connected" screen
  takes it in any case and spacing. Good for one device, once, within 24
  hours; typed attempts are rate limited to 10 a minute for everyone together. Opening the
  link spends nothing — messengers, mail scanners and the browser's safety checks fetch a
  link before the person does (Google did, three times, on the first try) — the page asks
  for a tap on "Connect this phone", and that POST is what redeems it. The device then
  stays signed in for a year, renewed whenever it is used: she never meets a login
  screen. `--list-passkeys` shows paired devices, `--remove-passkey grandma-phone` revokes
  one, `--logout` revokes everything including links not yet opened. An unpaired phone gets
  a screen telling it to open its link, and nothing else.
* **Facing the internet.** The muaddib flavour is meant to: there is no shell behind it
  (the terminal, file, upload and capture routes are closed, and there is no tmux), and the
  brain is built for hostile public chat rooms, running all its work in a VM sandbox. What
  a stranger with a stolen device session could still get is her conversation and your
  bill; the bill is capped by muaddib's `costPolicy` in the profile (per user, over a
  window) and by a limit of 30 voice-call setups an hour. Pairing redemptions are rate
  limited too, though a 192-bit code is not guessable anyway. The grandma deployment is
  reached through Tailscale Funnel (`tailscale funnel --bg --https=10000
  http://127.0.0.1:8723`), which exposes that one port only; the full pi-super stays
  tailnet-only.
* The Android wrapper only needs a URL, so pointing it at the simple instance should give
  the call the same real-phone-call treatment — not yet tried on a device.
* `npm run test:simple` runs it end to end with a fake meta agent and writes
  `/tmp/pi-super-shots/simple-*.png`.

## What it is not

* Not a sandbox. The agents run as the same Unix user with the same tools; the scoping is
  about attention and credentials, not containment. For containment, run the instance as
  a separate user.
* Not a different agent. If super's behaviour needs to change for everyone, it changes in
  `meta.ts`/`super-meta.ts`; the simple prompts only change tone and scope.
