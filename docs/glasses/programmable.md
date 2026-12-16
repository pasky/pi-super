# pi-super ↔ Even G2: programmable surfaces where *we* own audio + display

Date of research: 2026-12-16. Scope: (A) Even Hub plugins, (B) Even Enterprise SDK, (C) direct BLE / Faceclaw / MentraOS.
Legend: ✅ verified (source cited) · ⚠️ inferred / unverified, needs hardware test.

Sources fetched to disk:
- Even Hub docs (30 pages): `/tmp/g2-agent-options/hub/*.md` (fetched from https://hub.evenrealities.com/docs/…)
- SDK npm package `@evenrealities/even_hub_sdk@0.0.16`: `/tmp/g2-agent-options/repos/npm/evenrealities-even_hub_sdk-0.0.16/package/dist/index.d.ts`
- Enterprise SDK repo (beta.17, 2026-12-11): `/tmp/g2-agent-options/repos/even-realities_enterprise_sdk`
- Enterprise license terms: `/tmp/g2-agent-options/ent_terms.md`
- Community plugins: `/tmp/g2-agent-options/repos/*` and `/tmp/even-g2-re/*`

---

## 0. TL;DR

| | (A) Even Hub plugin | (B) Enterprise SDK in pi-super Android wrapper | (C1) Direct BLE from Linux | (C2) Faceclaw (custom FW) | (C2') MentraOS / phone-side BLE apps |
|---|---|---|---|---|---|
| Who owns the glasses link | Even app (we're a WebView guest) | **our app, exclusively** | our Linux box, exclusively | Faceclaw app (replaces Even app) | Mentra / our app (replaces Even app) |
| Raw mic PCM to us | ✅ 16 kHz s16le mono, `g2-microphone` perm | ✅ 16 kHz s16le mono (LC3 decoded natively) | ✅ raw LC3 (decode yourself) | ✅ | ✅ |
| Who does ASR | **us** (pi-super / gpt-live / local whisper) | **us** | us | us (Whisper/local/Soniox/… configurable) | Mentra cloud by default ⚠️ / us |
| Even features kept (notifications, dashboard, Even AI, Navigate, Conversate) | **all kept** | **lost while connected** | lost while connected | lost (replaced by Faceclaw equivalents) | lost |
| Background / phone locked | beta/published build should survive 5-min lock (QA gate); QR dev mode dies on lock | ours to manage (foreground service; already have one) | n/a (desk only) | Faceclaw's business | app-dependent |
| Audio reply | WebView plays via phone → earbuds/speaker (community-confirmed) | existing Telecom call path in wrapper | desk speakers | phone | phone |
| Proactive push from super | WS into running plugin; else Android notification mirrored by Even app; or Even Hub plugin notifications (≥60 s polling, not while plugin is open) | direct: server → WebView → native page | direct | via Faceclaw/OpenClaw-like hook | app-dependent |
| Effort for MVP | **S–M** (Vite TS app + small pi-super WS endpoint) | **M–L** (BLE owner, license, PCM→WebRTC bridge, page UI in Kotlin) | M (Python lib exists, but desk-only) | M (fork Faceclaw, custom FW risk) | L |
| Maturity / risk | public SDK 0.0.16, stable-ish, lots of community apps | **beta.17**, "first-time pairing still needs verification", provisional 8403 auth | RE'd, fragile | personal project, custom firmware | heavy stack |

**Recommendation:** start with **(A) an Even Hub plugin** that is a thin glasses front-end to pi-super (WS to pi-super, glasses PCM → pi-super, text/status ← pi-super, reply audio played in the WebView). It keeps every Even feature, gives us raw PCM with no Even cloud ASR in the path, and is a weekend-sized project. Use (B) only if the plugin lifecycle (background/lock) proves unworkable *and* pasky is willing to give up the Even app while super mode is on. (C) is not attractive except Faceclaw as a "full replacement OS" bet.

---

## A. Even Hub plugins

### A.1 Architecture ✅
- Plugin = web app (Vite/TS) packaged as `.ehpk`, run inside a WebView hosted by the Even Realities App (Flutter; Chromium WebView on Android, WKWebView on iOS). The Even app relays display/input over BLE. (`hub/get-started_architecture.md`)
- JS bridge `EvenAppBridge`: `bridge.callEvenApp(method, params)`; events via `window._listenEvenAppMessage` → `bridge.onEvenHubEvent(cb)`. (same)
- Full method list in SDK 0.0.16 (`index.d.ts:7-40`): getUserInfo, getGlassesInfo, set/getLocalStorage, getAppLocation, start/stopAppLocationUpdates, pickImageFromAlbum, captureImageFromCamera, createStartUpPageContainer, rebuildPageContainer, updateImageRawData, textContainerUpgrade, audioControl, imuControl, shutDownPageContainer. **No audio output, no BLE access, no arbitrary pixels, no fonts** (`hub/build_device-apis.md` "What the SDK doesn't expose").

### A.2 Display ✅ (`hub/build_display.md`)
- 576×288 per eye, 4-bit greyscale green. Containers placed by absolute px: ≤4 image + ≤8 other per page (12 total), exactly one `isEventCapture` container.
- Text: plain, left/top aligned, single firmware LVGL font (not monospaced), no sizes. Limits: 1000 chars on create/rebuild, 2000 on `textContainerUpgrade`; full-screen holds ~400–500 chars; firmware auto-scrolls overflow in the capture container. `textColor` 0–4 brightness. `@evenrealities/pretext` measures wrapping (line height 27 px → ~10 lines).
- `textContainerUpgrade` is the flicker-free in-place update (good for streaming super's replies; ASR template debounces to 120 ms because "the BLE queue can't keep up with per-token writes" — `repos/even-realities_evenhub-templates/asr/README.md`).
- Lists: ≤20 items × ≤64 chars, firmware-handled scrolling, no in-place update (rebuild). Good fit for "window list" / agent picker.
- Images: container 20–288 × 20–144 px (SDK 0.0.16), ~800 ms full refresh, LZ4 in transit, 100 ms pacing.
- No emoji; box-drawing/block chars available.

### A.3 Input ✅ (`hub/build_device-apis.md`, `index.d.ts:870-885`)
- Temple touchpads + R1 ring: CLICK(0), DOUBLE_CLICK(3), SCROLL_TOP(1)/SCROLL_BOTTOM(2) (swipe/scroll boundary), LONG_PRESS(9)/LONG_PRESS_RELEASE(10) (SDK 0.0.14+, app 2.2.9+), `eventSource` 1=right temple, 2=R1, 3=left temple (0.0.15+).
- Long-press pair is ideal for **push-to-talk** (start mic on 9, stop on 10). Caveat: OS claims *tap-then-long-press* for its contextual menu.
- System events: FOREGROUND_ENTER(4)/EXIT(5), ABNORMAL_EXIT(6), SYSTEM_EXIT(7), IMU_DATA_REPORT(8). Note the exit-dialog inverts foreground events (`/tmp/even-g2-re/nickustinov_even-g2-notes/docs/page-lifecycle.md:124-136`).
- Contextual menu: up to 10 custom action items (fire-and-forget) between system "Display off"/"Brightness" and "Close <app>" (`hub/build_contextual-menu.md`). Useful for "switch agent", "hush", "hang up".
- IMU: `imuControl(true, ImuReportPace.Pxxx)` → x/y/z floats; units undocumented. **Head-up gesture is not exposed as an event** ⚠️ (would have to derive from IMU).
- Wearing detection, battery via `getDeviceInfo` / `onDeviceStatusChanged`.
- Root-page double-tap **must** call `shutDownPageContainer(1)` (review requirement; irrelevant for private/beta use but OK to follow).

### A.4 Microphone ✅ (`hub/build_device-apis.md#audio`, `index.d.ts:1008-1027,1428`)
- `bridge.audioControl(true, AudioInputSource.Glasses | Phone)`; PCM arrives as `event.audioEvent.audioPcm: Uint8Array`, **16 kHz, s16le, mono** (single processed stream of the 4-mic array; per-mic + DOA "on roadmap").
- Extra per-frame metadata since 0.0.14: `speakerRole` (self/other/unknown, app-side inference) and `direction`.
- Permission model: `g2-microphone` / `phone-microphone` declared in `app.json`, user prompted at install/first use; capture only while `audioControl(true)` is held (`hub/reference_faq.md` Privacy).
- Glasses mic requires `createStartUpPageContainer` to have run first.
- Privacy: PCM goes glasses →(BLE, LC3)→ Even app (decodes) → our WebView. Nothing in the docs says the Even app forwards plugin audio to its cloud ASR; ⚠️ unverifiable without traffic capture, but by design the cloud ASR (Soniox/Qwen/Azure) is only used by Even's own features. This path does **not** require Even's ASR.

### A.5 Networking ✅ (`hub/build_networking.md`, `hub/reference_faq.md`)
- `fetch`, XHR, **WebSockets** allowed, gated by (1) `app.json` `network.whitelist` of exact origins (no wildcards officially; full origin e.g. `https://box.tailXXXX.ts.net`) and (2) normal CORS. `http://` only for LAN dev.
- **WebRTC**: not mentioned anywhere in docs; no community plugin found using `RTCPeerConnection` (GitHub code search + all cloned repos). ⚠️ Chromium WebView supports it technically; `getUserMedia` would need the Flutter host to grant WebView permission (unknown) — but we don't need getUserMedia: glasses PCM → AudioWorklet → `MediaStreamAudioDestinationNode` → `RTCPeerConnection.addTrack` is plausible. Must be tested on hardware.
- Proven community pattern for realtime voice: **glasses PCM over WebSocket** to a realtime model, reply audio played with Web Audio in the WebView — `repos/nekomoti22_Raphael` (Gemini Live via WS, README "返ってきた音声をそのまま再生"), `repos/huntsyea_hermes-even-hub-app` (binary PCM WS frames to a Tailscale-served bridge, whisper on the Mac, streamed text back), `repos/Tohoso_tmux-on-g2` (WS `/tmux` snapshot push + input).
- Tailscale works: hermes app whitelists `wss://<host>.<tailnet>.ts.net:8443` (`repos/huntsyea_hermes-even-hub-app/app.json`).
- Auth: plugin origin ≠ pi-super origin, so pi-super's passkey/cookie auth won't carry; need a **bearer token** (entered once in the plugin's phone-side settings UI, stored via `bridge.setLocalStorage`) + CORS headers on pi-super `/api/glasses/*`.

### A.6 Audio playback ✅/⚠️
- SDK has no audio output API (glasses have no speaker) ✅. But the WebView is a normal web page on the phone: `HTMLAudioElement`/MediaSource/Web Audio play through the phone's current route (earbuds/speaker). Community-confirmed: `repos/MrScautHD_Even-Voice-AI/README.md:134-137` ("Why audio plays on the phone… AirPods, Bluetooth headphones, wired, or speaker"), with the caveat "Browser audio context locked → tap the phone screen once to unlock" (README:156). Raphael plays Gemini Live audio the same way.
- ⚠️ Not a "call": it's media routing (A2DP to earbuds, no HFP), ducking rules apply, and starting playback while phone is locked / WebView suspended is unverified.

### A.7 Lifecycle & background ✅/⚠️ (`hub/build_background-lifecycle.md`, `hub/test_beta-testing.md:120-160`, `hub/reference_faq.md`)
- Official stance: "Do not assume JavaScript, timers, or connections keep running after background or lock" (iOS); Android: host process may be reclaimed. FAQ: "Can I make network calls while backgrounded? **No.** WebView is suspended on background."
- But: QA requires **beta/published apps to survive a 5-min phone lock** with state preserved; "Private builds survive briefly but not 5 minutes; **Local Testing [QR] dies the second the phone locks**" (`test_beta-testing.md:122`).
- SDK 0.0.10 "Stronger WebView background keep-alive"; SDK shadows `setTimeout`/`setInterval` through native host timers ("native-fire") — seen in obfuscated `dist/index.js` and changelog 0.0.16 "Fixes repeated execution of setTimeout/setInterval callbacks". Third-party write-up claims "The app keeps working with the phone locked and the Even app in the background" (hinty.eu/blog/even-hub-apps). ⚠️ So: on Android, a **beta-promoted** build with the Even app's own foreground service probably keeps running; WS may drop and must reconnect. Needs hardware test.
- Display off / glasses asleep: ⚠️ undocumented whether page + mic persist. Plugin page stays "mounted" under OS overlays (contextual menu, notification pop-ups) ✅ (`build_contextual-menu.md` "The menu is a foreground overlay").
- Launch: from phone app or **glasses menu** (beta/published only); SDK reports `launchSource` = `appMenu | glassesMenu` ✅ (`index.d.ts:66-80`). **No wake-word / gesture launch API**; "Dashboard layouts and AI skills are coming" (overview) ⚠️ — future hook for "Hey Even, ask super".
- Persistence: `bridge.setLocalStorage/getLocalStorage` (host-backed), browser localStorage/IndexedDB also persist ✅.

### A.8 Coexistence with Even features ✅
- The Even app stays the glasses host, so phone notification mirroring, Dashboard, Even AI, Conversate, Navigate etc. remain available when the plugin isn't open.
- Phone notifications pop over a running feature and return to it afterwards (support article https://support.evenrealities.com/hc/en-us/articles/14274501482639 — "If a feature such as Navigate or Teleprompt is running, it will continue running in the background"; "Don't disturb other features" option). ⚠️ assumed to apply to Hub plugins too.
- Even Hub **plugin notifications** (Widget `notify.endpoint`, POST polled every ≥60 s, ≤1 notification per poll, title 100 / body 1000 chars) are **not accepted while any Plugin experience is running** and need an installed (not QR) build (`hub/build_notifications.md`).
- Widgets: Dashboard card (5 shared slots), data GET polled every ≥60 s by the Even app — good for "super: 2 agents busy, 1 waiting for you" glanceable status (`hub/build_widgets.md:117-137`).

### A.9 Distribution ✅
- Dev: `evenhub qr --url http://<lan-ip>:5173` (Developer Mode in Even app) — URL can be anything reachable incl. pi-super itself serving the plugin, but dies on lock.
- Private build: `evenhub pack` + `evenhub upload`, install from phone (manual tap). Beta: `evenhub promote <ver> --to beta` + self as Active tester → appears on **glasses menu**, survives lock, **no review needed**; published apps need review. `.ehpk` practical cap ~10 MB (`hub/test_private-testing.md`, `hub/test_beta-testing.md`, `hub/reference_faq.md`).
- Requires dev account at hub.evenrealities.com.

### A.10 Example plugins & patterns (GitHub)
- Official: `even-realities/evenhub-templates` (minimal, **asr**, image, text-heavy). ASR template: mic → provider-agnostic `SttClient` stub → 120 ms-debounced transcript → double-tap exit.
- Agent/voice clients: `huntsyea/hermes-even-hub-app` (+ `hermes-evenhub-bridge`; tap-record / tap-stop / review / send, streaming deltas, tool-call rows; whisper on Mac; terminal-style), `nekomoti22/Raphael` (Gemini Live WS realtime voice), `MrScautHD/Even-Voice-AI` (wake word via browser STT, TTS to phone), `kickstartcrew/relaysight` (push-to-talk → Telegram agent), `tntpsu/even-voice-shim` (PTT → Cloudflare Worker → Deepgram, 1.0–1.4 s), `ItsRuntimeException/even-g2-dot-assistant` ("Hey Dot" → n8n), `brianmatzelle/even-g2-agentic-app` (WS chatbot + MCP).
- tmux / coding agents: `Tohoso/tmux-on-g2` (WS bridge streams a tmux pane, double-tap voice input), `notmarkopadjen/muxway-glasses-even`, `liyiyuian/tmuxor`, `nicholpt/g2-crossbar`, `answertree/claude-fleet`, ~45 more in `/tmp/even-g2-re/pangoleen_awesome-even-realities-g2/README.md:617-670`.
- Adjacent official surface (not plugin): **Even Terminal** — `@evenrealities/even-terminal` laptop CLI speaking SSE/REST to the Even app, which renders agent output + R1 input; `lallenlowe/even-terminal-pi` already wraps **`pi --mode rpc`** as a provider (`repos/lallenlowe_even-terminal-pi/README.md`). ASR there is Even's ⚠️. Worth a separate look as "zero-glasses-code" option for super.
- Native helpers: `aegray/even_native_bridge`, `MrDorachan/GlassPort` (Android localhost servers that give plugins native phone features) — a pattern we could reuse with pi-super's wrapper (plugin ↔ `http://127.0.0.1:PORT` on the phone) ⚠️ whitelist must allow it.

### A.11 pi-super integration design (plugin)
```
G2 mic ─BLE─▶ Even app ─▶ plugin WebView ──wss (token)──▶ pi-super /api/glasses/ws
                                │  ▲                         │  ├─ PCM → realtime (gpt-live) or dictation → super
G2 display ◀─BLE─ Even app ◀────┘  └── text/status/audio ────┘  └─ speak()/window events → push
```
- **Voice option A1 (simplest, text-first):** long-press = PTT; PCM chunks over WS; pi-super runs the existing dictation realtime session server-side (or local whisper) → text → `super` chat turn; super's replies stream back as text to a scrolling text container; optional TTS audio frames back over WS played in the WebView. Latency ≈ BLE (~50–100 ms) + upload + ASR (~0.5–1 s) + LLM.
- **Voice option A2 (full duplex like the phone call):** WebView builds a WebRTC peer to pi-super's `/api/voice/offer` using a synthetic MediaStream from glasses PCM, remote track → `<audio>` (earbuds). Reuses voice.ts almost unchanged. ⚠️ WebRTC inside Even's WebView untested — prototype first. Fallback: server-side realtime session with a PCM-over-WS relay (needs a server-side `VoiceProvider` transport; ⚠️ whether gpt-live/Codex creds allow WS realtime unknown).
- **Proactive push:** while plugin is open → WS message → `textContainerUpgrade` (+ optional audio). When closed → (a) pi-super Android wrapper posts an Android notification which the Even app mirrors to the glasses (no plugin needed; content passes through Even app locally ⚠️), or (b) Widget `notify` endpoint on pi-super (≥60 s latency, not while plugin open). Also a Widget card for agent status.
- **Display mapping:** list container = tmux windows (≤20 × 64 chars: name + status), text container = super transcript / reader-mode pane tail (~10 lines × ~45 chars), contextual menu = hush / hang up / switch window / read pane.
- **Effort:** S–M: ~500–800 LOC TS plugin + ~150 LOC pi-super endpoint (token auth, CORS, WS, PCM sink). Beta promotion for glasses-menu launch and lock survival.

---

## B. Even Enterprise SDK

### B.1 What it is ✅
- Repo `github.com/even-realities/enterprise_sdk`, Apache-2.0, **version 0.1.0-beta.17** (`VERSION`, README; last commit 2026-12-11). Native Kotlin (Android, Maven Central `com.evenrealities.devices:even-devices-native-android:0.1.0-beta.17`, minSdk 21, JVM 17, Kotlin 2.1, AAR with native LC3 libs) + Swift XCFramework; Flutter adapter in `even-realities/flutter_enterprise_sdk`. ~21 kLOC Kotlin incl. vendored `fzfstudio/ezw_ble` BleManager (6.4 kLOC).
- README "What's new": "First-time pairing on physical glasses still needs verification." `native/protocol/README.md:16-18`: the 8403 auth payload "reflects the **provisional** encoder. Firmware has not finalized the wire format." → **beta maturity**.
- Requires glasses firmware ≥2.5.0 (enterprise license key) (`hub/enterprise_index.md`).

### B.2 Android API surface ✅ (`docs/enterprise/enterprise-android-sdk.md:280-400`)
- `EvenDevicesAndroidBle.instance`: `initialize(context, licenses, onEvent, onG2AuthEvent, onG2TimeSyncEvent, onG2ConnectionEvent, onEvenHubEvent[, onOtaEvent])`, `scan/stopScan`, `connectG2(sn, left, right)`, `disconnectG2`, `syncG2Time`, `openEvenHubTextPage(text≤64B)`, `executeEvenHubCommand(cmd, map, cb)`, `closeEvenHub`, `startOta/cancelOta`, `reset`.
- Ten Even Hub commands: createPage, rebuildPage, updateText (≤1999 B), updateImage (pre-encoded firmware format, ≤1 MB, no PNG conversion!), shutdownPage, heartbeat (native, every ~5 s), audioControl, imuControl (100–1000), menuStartupFailed, menuSubitemResponse. Same container model/limits as plugins (8 text/4 list/4 image, 12 total; text ≤999 B on create). Menu items can have sub-items (toggles) — richer than plugin menus.
- Input events: click, doubleClick, scrollUp/Down, longPress/Release, foregroundEnter/Exit, exit/abnormalExit, imuData, menuItemClick, menuSubitemSwitch, menuStartup, timeoutPageEnter/Exit; source leftGlasses/rightGlasses/ring.
- **Mic**: after page `active`, `audioControl(enabled=true)` → `event=="audioEvent"`, `details["audioPcm"]: ByteArray` s16le 16 kHz mono, 1600 B per 5-frame batch (=50 ms), plus speakerRole/direction. Requires firmware STREAM service 6450/6402. Raw LC3 is withheld (`docs/enterprise/enterprise-android-sdk.md:345-362`).
- No R1 ring connection API (ring gestures arrive only via glasses), no notification composition API, no image conversion, **no background auto-reconnect / state restoration** ("persistent/background automatic reconnection" out of scope; host owns "foreground reconnect policy") (`docs/enterprise/enterprise-android-sdk.md:13-17`, `docs/ARCHITECTURE.md:22`).
- Process rule: "Only one native SDK owner may exist in the process. Do not open a second BLE implementation…" (`:404`).

### B.3 Connection model / coexistence with Even app ✅
- License terms §4.1: "A Device can maintain an active connection to **only one Application at a time**." (`ent_terms.md:57`). Troubleshooting: "check whether another phone/app holds them" (`docs/enterprise/enterprise-ios-sdk.md:257`; Android `:412` "whether another phone owns the glasses").
- Even's launch post: "Employees use Even G2 entirely through your application. There's no need to install the Even Realities consumer app" (evenrealities.com/blogs/news/introducing-the-even-g2-enterprise-sdk).
- ⇒ **Exclusive takeover.** While pi-super owns the glasses: no Even phone-notification mirroring, Dashboard widgets, Even AI, Conversate, Translate, Navigate, Teleprompt, Even Hub plugins. Switching back = `disconnectG2()` in our app and letting the Even app reconnect (⚠️ the Even app's auto-reconnect may fight us; on the same phone the OS-level GATT link may even be shared — SDK handles "already connected at system GATT" (`BleManager.kt:1522-1526`) — but firmware-level session ownership is single). Needs hardware test of hand-over UX.
- Uses a separate enterprise GATT service (8450/AUTH 8403) then business auth; consumer 5450/54xx path is not a fallback (`docs/ARCHITECTURE.md`).

### B.4 Licensing ✅ (`hub/enterprise_licenses.md`, `ent_terms.md`)
- License = (glasses serial, Android applicationId) pair, signed; `<appId>.licenses.json` from portal → `EnterpriseLicenseBundle.fromJsonString`. Verified locally on the glasses, no Even servers at runtime.
- 3 free licenses per dev account "for development and testing"; production use of free licenses needs written agreement (personal use = gray zone ⚠️, practically fine). Licenses never expire, can't be returned. Our appId would be `dev.pasky.pisuper`.

### B.5 Embedding in pi-super's wrapper — effort
- Wrapper today: 1.3 kLOC Kotlin (`android/app/src/main/java/dev/pasky/pisuper/*`), minSdk 26, FGS `phoneCall|microphone`, Telecom self-managed call (`docs/android.md`).
- Work items (≈ M–L, 1–2 weeks incl. hardware debugging):
  1. Add dependency + BT permissions + license asset; a process-scoped `GlassesController` (single SDK owner), scan/pair UI in SetupActivity, remember SN/endpoints.
  2. Foreground service type `connectedDevice` (keep link alive when screen off; own reconnect policy since SDK has none).
  3. **Audio bridge into WebView**: PCM ByteArray → `WebMessagePort`/`evaluateJavascript` (32 kB/s) → AudioWorklet → `MediaStreamAudioDestinationNode` track substituted for `getUserMedia` in `voice.ts`. Reply audio keeps using the existing Telecom call route (phone speaker / BT earbuds). Alternatively stream PCM straight to pi-super server.
  4. Page UI in Kotlin (or JS → native bridge `PiNative.glasses.*`): transcript text, window list, menu items; map tap/long-press/scroll to call controls (PTT, hush, hang up).
  5. Push: pi-super already has a live WS to the PWA → JS → `PiNative.glasses.show(text)` → updateText. Works whenever the wrapper process/FGS is alive.
- Who does ASR: us (gpt-live realtime / dictation). Latency: BLE + 50 ms batches + WebRTC → same as phone-mic call.

---

## C. Alternatives

### C1. Direct BLE from Linux (even-g2-protocol, open-g2-hub)
- `/tmp/even-g2-re/ithinkthisiscool_even-g2-protocol` (Python, `lc3py` decoding of 205-byte mic bursts, IMU, dashboard widgets) and `ithinkthisiscool_open-g2-hub` ("standalone, completely offline **replacement** for the companion app", intercepts "Hey Even" and proxies raw audio to custom LLMs; both lenses must be OS-bonded; mic on notify 6402; EvenHub heartbeat SID 0xE0 every ~4 s) ✅ README.
- Coexistence: replaces the Even app ⇒ glasses can't be connected to the phone at the same time ⚠️ (single phone/host session; enterprise terms say one app at a time). Switching requires turning off phone BT / Even app.
- **Range**: BLE ~5–10 m from the dev box → desk/room only; useless for driving/cooking/hiking, which are pi-super's headline use cases.
- ASR: ours (local whisper/parakeet possible — fully private). Audio reply: desk speakers / PC headset. Push: trivial (same box). Effort: M; fragile RE protocol, firmware updates may break.
- Better variant of the same idea: **phone as BLE bridge, PC as brain** — `expectbugs/G2CC` (Android FGS relays BLE↔WS to a Node server that composes frames; Parakeet ASR) and `aaronrau/workbench` (direct-BLE Android, continuous LC3, on-device ASR, soft-kiosk Hub page, background reconnect; documents firmware limits). Same exclusivity cost as (B) but no license, more RE risk.

### C2. Faceclaw (`/tmp/even-g2-re/jimrandomh_faceclaw`, active 2026-12-13)
- Android/iOS app **+ custom firmware** (patched stock FW via g2flash) replacing the Even app. Features: on-device "Hey Even" wake word, assistant with Whisper/on-device/Soniox/ElevenLabs STT and Anthropic/OpenAI/OpenAI-compatible/OpenClaw backends, Android notification mirroring, Glanceboard dashboard, tmux-over-SSH and g2mirror terminal mirroring, runs EvenHub plugins "mostly-compatible", full 640×480 display, buzzer, extension API (`@faceclaw/evenhub-extensions`: window lifecycle, dictated text, voice-assistant tools, screen timeout) ✅ README.
- For pi-super: the closest thing to "Jarvis OS"; a pi-super provider could plug into its OpenAI-compatible or OpenClaw-agent hooks, or ship as an EvenHub plugin using Faceclaw extensions. Loses official Even features/updates; custom-firmware and single-maintainer risk. Effort M (integration) but high ownership risk.

### C3. MentraOS (`/tmp/even-g2-re/mentraos`)
- Has a full G2 driver (`mobile/modules/bluetooth-sdk/.../sgcs/G2.kt`, 5.4 kLOC; EvenHub protocol, LC3 mic on 6402). Replaces the Even app; apps are cloud "MentraOS apps" (audio typically routed via Mentra cloud ⚠️). Heavy stack, not aligned with "our own server" privacy goal unless self-hosted. Effort L.

---

## D. Per-surface summary: ASR / latency / audio replies / push / effort

| Surface | ASR | Latency path | Audio reply | Proactive push | Effort |
|---|---|---|---|---|---|
| A plugin | ours (pi-super realtime/dictation or local whisper) | glasses→BLE→Even app→WebView→wss→pi-super→model | WebView media on phone→earbuds (not a call) | WS into open plugin; else Android notif mirrored by Even app; Widget notify ≥60 s | S–M |
| B enterprise | ours | glasses→BLE→our app→WebView WebRTC→OpenAI | existing Telecom call route | direct, any time app alive | M–L |
| C1 Linux BLE | ours (local possible) | glasses→BLE→dev box | PC audio | direct | M, desk-only |
| C2 Faceclaw | ours/configurable | glasses→BLE→Faceclaw→provider | phone | via Faceclaw agent hooks/notifications | M + FW risk |
| C3 MentraOS | Mentra cloud ⚠️ / ours | glasses→phone→Mentra cloud→app | phone | Mentra APIs | L |

## E. Open questions to test on hardware (in order)
1. Beta-promoted plugin: does mic capture + WS keep running with phone locked for 10+ min and with glasses display asleep? (decides A vs B)
2. Does `RTCPeerConnection` work in the Even app's WebView (synthetic track from glasses PCM, remote audio playback)?
3. Can WebView audio start/continue while the phone is locked (autoplay gate)?
4. Does a running plugin keep mic/page when an Android notification pop-up appears?
5. (B only) hand-over between Even app and enterprise app: time to switch, does the Even app keep stealing the link?
