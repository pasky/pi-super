# G2 lock test

This test decides whether a pi-super glasses client can be an Even Hub plugin (docs/glasses.md).
The question: with the phone **locked**, does a plugin keep getting glasses-mic audio and keep its WebSocket up?
Even's docs only promise that a backgrounded WebView "may" be suspended.

`plugin/` streams the glasses mic plus a once-a-second heartbeat to `receiver.mjs`.
Heartbeats made while the socket is down are queued and sent on reconnect. That lets the report tell three cases apart:
- JS kept running, but the network was cut;
- JS was frozen;
- JS ran, but the mic went quiet.

The plugin also reopens the mic itself after 3 s without frames, and reports what the WebView offers (WebRTC, AudioContext).
On the glasses: **tap** beeps on the phone and arms a beep every minute (can audio play while locked?); **double tap** exits.

## Server side (done once)

```sh
node contrib/g2-locktest/receiver.mjs     # or: systemd-run --user --unit g2-locktest …
tailscale serve --bg --https=8443 http://127.0.0.1:8731
```

To undo: `tailscale serve --https=8443 off`, then `systemctl --user stop g2-locktest`.
The phone needs **Tailscale on**.

## Getting the plugin onto the glasses

Only a **beta** install behaves like a real app on a locked phone. QR dev builds die the moment the phone locks, and private builds last only briefly.

```sh
cd contrib/g2-locktest/plugin
npm install && npm run pack                  # → g2-locktest.ehpk
npx evenhub login                            # your Even Realities account
npx evenhub create g2-locktest.ehpk --name "G2 lock test" --tagline "mic + socket survival test"
npx evenhub testers add <your account email> # then accept the invitation email
npx evenhub promote 0.1.0 --to beta
```

Then on the phone: Even Realities app → **Me → Beta tester** → Install. Allow the microphone permission when asked.

## The test

1. Start it from the glasses menu (or the app). The glasses show `LOCK TEST`, mic frames per second and `net up`.
2. Tap once: you should hear a beep from the phone or earbuds.
3. Lock the phone and keep wearing the glasses. Talk now and then for 10 minutes.
   Once in the middle, have someone send you a notification or message.
   Note whether you hear the minute beeps.
4. Unlock. Look at the glasses (do the counters still move?), then double tap to exit.
5. `node contrib/g2-locktest/receiver.mjs --report` summarises the run:
   - JS pauses;
   - seconds with no mic frames;
   - audio gaps;
   - reconnects;
   - what the WebView supports.

   The audio is in `/tmp/g2-locktest/<run>/audio.wav`. Listen to it to check that the quiet parts really were silent.
   `journalctl --user -u g2-locktest` has the live log.

## Reading the result

- **No JS pauses, audio throughout:** the plugin route works, so build the real client as a plugin.
- **JS keeps running but the mic dies:** see whether the auto-reopen (`mic restarts`) brings it back.
- **JS frozen while locked:** the plugin is only good with the phone unlocked. Hands-free use then needs the Enterprise SDK (surface D).
