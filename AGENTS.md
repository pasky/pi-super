# Working on pi-super

## A change is not live until the server is restarted

pi-super is a **long-running server** (usually `systemctl --user` — see
`contrib/pi-super.service`). Half of a change deploys itself and half does not, which makes
for a genuinely nasty debugging session:

- **client** (`src/client/**`): served from `dist/client` on disk per request, and the
  build hash in `hello`/`pong` makes open phones reload themselves. Lands after `npm run
  build`, no restart.
- **server** (`src/server/**`, `src/meta/**`): lives in the running process. A stale server
  keeps happily serving the *new* client, then **silently ignores** every new control
  message (`onControl`'s `switch` has no `default`) and every new query parameter. The
  symptom is "the new feature does nothing at all", with no error in any log.

So, after touching server code:

```sh
npm run build && systemctl --user restart pi-super   # or restart however it was started
```

`contrib/hooks/post-commit` does this automatically (`git config core.hooksPath
contrib/hooks` to enable). The server also reports `stale: true` in `hello` when
`dist/server/server.js` is newer than the process, and the client nags about it — but do
not rely on that, it only tells you afterwards.

**Green tests do not mean the running instance works.** Every harness
(`tests/mobile-shots.mjs`, `tests/smoke.mjs`) spawns its *own* server from fresh `dist`, so
it cannot see a stale live process. When a change is meant to be tried on the phone, say
explicitly that the server was restarted.

## Testing

- `npm test` — unit tests, no tmux needed. **Always run it under `timeout`**: a bug that
  leaks a child process hangs `node --test` forever rather than failing.
- `node tests/mobile-shots.mjs` — real headless Chrome with Pixel metrics against a real
  throwaway tmux; drives touch gestures, writes screenshots to `/tmp/pi-super-shots/` and
  runs layout/behaviour checks. This is the only place phone layout is verified — look at
  the screenshots, not just the PASS lines.
- `node tests/direct-chat.mjs` — direct mode (talking to one pi in a window) end to end:
  a fake pi TUI on a throwaway tmux, real server, the chat socket switched to it.
- `node tests/slow-link.mjs` — the terminal over a throttled link (100 kbit/s, 250 ms):
  a pi-like ?2026 redraw storm must stay near the present and, once quiet, the browser's
  screen must equal tmux's. Run it after touching the terminal stream (flow control,
  compression, the term socket).
- `node tests/smoke.mjs <url> <token>` — e2e against a live tmux; needs a throwaway session
  (it types into panes and kills windows). Extract the token with
  `grep -oP 'token=\K\S+'`, or start the server with `--auth token`.
- Scratch/state dirs in tests come from `tempDir()` in `tests/lib/tmp.mjs`, never bare
  `mkdtemp`: they are removed on exit and on SIGINT/SIGTERM (after Chrome/servers are
  killed and awaited via `killAndWait`). `PI_SUPER_KEEP_TMP=1` keeps them and prints paths.

## Finishing a change

Carry every change through to the end without being asked: typecheck (`npm run
typecheck`), `npm test`, then commit. The post-commit hook builds and restarts the live
server. If Android code changed, also build the APK (`npm run build:android`), run
`contrib/serve-apk.sh`, and paste the QR code it prints into your reply (in a code block)
together with the URL as a link. That is how the APK gets onto the phone: no typing, no
adb, no Taildrop. Only stop short of committing when told to.

## Conventions

- No formatter is configured (prettier's defaults fight the house style: tabs, wide lines).
  Match the surrounding code; do not reformat files you touch.
- Comments explain *why*, especially the non-obvious constraint that forced the shape of
  the code. Do not narrate what the next line does.
- Commit with scoped `git add <paths>`. `git add -A` here has already swept up an editor
  swap file from a live editing session.
