# Even G2: privacy and cloud data flows (2026-12-16)

> Copy of `whisperer/docs/research/even-g2-privacy.md`; the linked evidence reports (`even-g2-privacy/*.md`) live in the whisperer repo.

The goal is to inventory every path by which mic audio, display content and other data leave the
glasses/phone. Each path is a candidate to rebuild outside Even's cloud.

Sources (full reports with evidence in [`even-g2-privacy/`](even-g2-privacy)):
- [`official.md`](even-g2-privacy/official.md): privacy policy, all 250 Zendesk help articles, store labels, Even Hub and Enterprise SDK docs.
- [`protocol.md`](even-g2-privacy/protocol.md): community reverse engineering, i.e. BLE protocol libraries, the openCFW firmware decompilation, MentraOS, Faceclaw and g2flash.
- [`apk.md`](even-g2-privacy/apk.md): static analysis of `com.even.sg` **v2.5.0**, the current Android app. It is Flutter and Jiagu-packed. Strings were pulled from `libapp.so` and the Java side was run through jadx. [`endpoints.txt`](even-g2-privacy/endpoints.txt) lists the 235 backend API paths.

Legend: ✅ means primary evidence (a string or code in the app/firmware, or an official doc). ⚠️ means inference or a secondary source.
Firmware findings come from community analysis of firmware **2.2.6.10 to 2.3.x**. The G2 ships with 2.5.x by now, and nobody has re-checked the security points (no signature, fixed BLE auth, no required encryption) on it.
Nothing here has been verified on the wire yet; see "Open questions".

## Architecture in one picture

```
 glasses (BLE only, no Wi-Fi ✅)  ──BLE──►  phone app com.even.sg  ──HTTPS/WSS──►  clouds
  4 mics, GX8002 voice DSP                 LC3 decode → PCM            ├ ASR: Soniox (main), Qwen, Tencent, Azure (translate)
  on-glasses wake word "Hey Even"          ASR clients with keys        ├ Even backend api*.evenreal(ities).co(m): AI, Conversate,
  renders all UI itself from               fetched from Even config     │   notes, translations, KB/memory, logs, analytics, OTA, account
  phone-sent text/widgets                                               ├ Firebase (Analytics, Crashlytics, Remote Config, FCM)
                                                                        ├ GCS signed-URL upload (sampled audio, opt-in)
                                                                        └ Mapbox / HERE / Google Maps (Navigate)
```

The glasses themselves have **no internet path** ✅ (the FCC filing covers 2.4 GHz BLE only, and the firmware has no Wi-Fi).
Everything cloud-bound goes through the phone app, so whoever controls the phone side controls the privacy story.

## (a) Microphone

**When it turns on**
- ✅ **"Hey Even" wake word.** It is detected **on the glasses** by the GX8002 DSP (`lvp_kws` in the openCFW decompile; Faceclaw notes "the wakeword is now detected by the glasses firmware itself").
  - While the setting is on, the mics are powered and listening locally all the time, including with the display off.
  - The wake word is blocked in Silent Mode and when the glasses aren't worn.
  - It is a phone-side setting (`voiceSwitch`), which MentraOS forces off on every connect.
- ✅ **Even AI from a long press** on the touchpad or the R1 ring (on by default), hold-to-talk, or optional
  "Continuous listening", whose auto-exit can be set to *Never*.
- ✅ **Explicit sessions:** Conversate, Translate, Transcribe, Teleprompter AI mode (voice-tracked scrolling), QuickNote.
  Conversate and Translate keep running with the display off.
- ✅ **Any connected BLE client** can turn the mic on with one command (SID 0xE0 cmd 15). There is no LED, no hardware switch,
  and no indicator forced by the firmware. The only indicators are the stock app's on-screen animations.
- ⚠️ Firmware also contains a path that records raw PCM to the glasses' own flash (`/audio/*.pcm`, looks diagnostic) and a factory-test
  recording mode. Both were found by static analysis only.

**Where the audio goes** (from the app, v2.5.0)
- ✅ The glasses send LC3 at 16 kHz in 10 ms frames, 5 frames per BLE packet. The phone decodes it with `liblc3.so`, and the phone's own mic can be used instead.
- ⚠️ For speech recognition, **the audio goes straight from the phone to third-party ASR, not through Even's servers**.
  The provider clients and endpoints are ✅ in the app. Which one gets a given session is decided by remote config (`asr_provider_routing`), so the routing below is inferred until we see it on the wire:
  - **Soniox** looks like the main provider: `wss://stt-rt.soniox.com/transcribe-websocket/` with Opus uplink; files go to `api.soniox.com`.
  - **Alibaba Qwen ASR** runs in a "dual" mode alongside Soniox. Its URL comes from remote config (`common_qwen_asr_url`).
  - **Tencent** handles Chinese.
  - **Microsoft Azure Speech** is used for Translate (`com.even.translate.azure`).
  - The provider API keys are delivered to the phone through Even's remote config (`common_*_asr_api_key`).
- ✅ On-device ASR (sherpa-onnx) exists **on iOS only**. The app says: "On-device ASR rollout currently supports iOS only. Android can test Soniox only."
- **Raw-audio upload to Even.** ✅ The code uploads audio to Google Cloud Storage through a signed URL from `/v2/g/even_asr/audio_url`.
  - ⚠️ The server sets a sampling `ratio`. That it uploads only a sampled fraction is inferred from the name.
  - It is gated on both consents: "skip: consent not granted (need usageData && audio)". In the UI these are "Share usage data" → "Include audio recordings".
- ✅ The policy says raw audio is "deleted immediately following transcription", including by the third-party providers. Exceptions:
  the opt-in sample above, and the mic-test recording you can attach to a problem report.

**What happens to transcripts (text)**
- ✅ **While a feature runs**, its text goes to Even's backend:
  - Even AI: `/v2/g/jarvis/chat`, plus sentiment, suggestions and voice-cleanup endpoints.
  - Conversate: a websocket at `/v2/g/jarvis/conversate/ws`, plus `/insights`. ⚠️ That this carries text only is inferred.
- ✅ **Kept server-side only with separate opt-ins** (each its own toggle):
  - the "AI Memory" knowledge base, which auto-syncs conversations (`/knowledge-base/conversate/auto-sync`);
  - cloud backup of Conversate/translation history, notes and teleprompter scripts (`/sync/upload` and friends).
- ⚠️ The LLM behind Even AI ("EvenLLM") is not identified.
- ✅ The privacy policy narrows "not used for training": prompt engineering and retrieval are excluded from the term.

## (b) Display content and other data

**Display**
- ✅ The glasses render all UI themselves from structured text, widgets and optional 4-bit images sent over BLE.
  No command to read the screen back is known. No *automatic* framebuffer or screen-content upload was found in the app.
  ✅ A problem report can carry screenshots, but only ones you attach yourself (`official.md`).
- The content shown, however, mostly *originates* in the cloud, or the cloud sees it:
  - AI answers;
  - Conversate cues and summaries;
  - translations;
  - dashboard news, stocks and weather (fetched from Even's API: on a 30-minute refresh, when the glasses leave the case, and on Android at every phone screen-on);
  - Navigate (Google Maps / Mapbox / HERE).

**Notifications**
- ✅ They are documented and coded as BLE-only and never uploaded.
- On iOS the glasses read notifications directly from iOS over BLE (ANCS).
- On Android the app forwards them through a NotificationListener.
- ⚠️ A debug flag dumps full notification contents into logs, and those logs can be uploaded.

**Calendar** ⚠️ is synced to the glasses. No upload endpoint for it was found in the app, but Even doesn't document that it stays local.

**Logs and telemetry**
- ✅ App, glasses and ring logs upload to `/v2/g/filelogs/upload`.
- ✅ **"lowkey_log"**: a server push makes the app silently collect logs, gated on usage-data consent ("usage_data not granted, drop lowkey_log").
- ✅ Device-operation logs and plugin install/use history are listed in the policy with no toggle.

**Analytics**
- ✅ Even's own analytics: `/dot-events/app`.
- ✅ Firebase Analytics and Performance (off in the manifest, ⚠️ enabled after consent).
- ⚠️ **Crashlytics** (including native crashes) has no manifest opt-out, so it is likely always on.
- ✅ Mapbox telemetry, plus IP geolocation via `ipapi.co` and Cloudflare `cdn-cgi/trace`.

**Account**
- ✅ It is **mandatory**: the glasses are bound to an account by serial number on the server (`/bind_device`, `/is_sn_in_blacklist`).
- ✅ Official Q&A: "all functions … require a Bluetooth connection and an internet connection".

**Firmware updates**
- ✅ The app gets updates from `/v2/g/check_firmware` and `cdn.evenreal.co/firmware/<md5>.bin`.
- ✅ (≤ 2.3.x) The image is checksum-checked only, without a signature; g2flash flashes patched firmware this way. ⚠️ Not re-checked on 2.5.x.
- ⚠️ The decoded app factory-resets glasses whose serial number is blacklisted.

**Store labels vs. policy** ✅ Google Play says "doesn't collect or share any user data", and Apple's label lists only health, location and email.
Both contradict the privacy policy.

## BLE attack surface (matters as much as the cloud)
(As analysed on firmware ≤ 2.3.x; see the note at the top.)
- ✅ The app-level "auth" is a constant frame, the same for every client.
- ✅ No GATT characteristic requires encryption. Pairing, when it happens, is Just Works.
- ✅ The glasses stop advertising while a host is connected.
- So while the phone is connected, others are locked out. **When the phone is away or BT is off, any nearby device can
  likely connect, turn the mic on, or flash unsigned firmware** ⚠️. This follows from the protocol; nobody has demonstrated it as an attack.
- ✅ The advertisement includes the serial number and MAC, so the glasses can be tracked.

## Hardening now (stock app)
1. Settings → privacy:
   - turn **off "Share usage data"**: this kills the audio sampling, lowkey_log and most analytics;
   - turn off cloud backup and AI Memory / knowledge-base auto-sync;
   - delete anything already uploaded, because turning backup off doesn't delete it.
2. Turn off "Hey Even" and the long-press → Even AI binding unless you want them.
   Silent Mode (hold both touchpads for about 1 s) blocks the wake word and touch controls. It is *not* documented as switching the mics off,
   so it is no kill switch. The only sure one is the charging case.
3. Leave the phone connected, or put the glasses in the case. Don't leave them out and unconnected (open BLE).
4. Avoid Conversate/Translate for anything sensitive: the audio goes to Soniox/Azure/Qwen and the text to Even.
5. Every app update can change all of the above, because the ASR providers are remote-configured.

## Rebuild inventory: what to replace with our own stack

| # | Flow | Cloud today | Local / self-hosted replacement |
|---|------|-------------|---------------------------------|
| 1 | Mic audio → ASR | Soniox / Qwen / Tencent / Azure, direct from phone | LC3 decode + **local Whisper** (this repo's `asr/` pipeline) |
| 2 | Wake word / AI trigger | on-glasses KWS → phone → Even | keep the on-glasses KWS event (open-g2-hub already hooks it) or a touch gesture → our agent |
| 3 | Even AI (LLM answers) | Even `/jarvis/chat` (unknown model) | our LLM endpoint (the app also has a sanctioned custom OpenAI-format agent option) |
| 4 | Conversate (live transcript, cues, summary) | Even ws + insights | local ASR + local or own LLM summariser |
| 5 | Translate | Azure Speech translation | local ASR + MT (e.g. NLLB / LLM) |
| 6 | Teleprompter voice tracking | cloud ASR on Android | local streaming ASR + alignment |
| 7 | QuickNote / notes / history / AI Memory | Even backup + knowledge base | local files |
| 8 | Dashboard (news, stocks, weather, calendar) | Even API feeds | our own feeds pushed via the dashboard widgets (decoded in even-g2-protocol) |
| 9 | Notifications | BLE only (iOS: ANCS direct) | already local; on Linux/Android push them ourselves (MentraOS implements this) |
| 10 | Navigate | Google / Mapbox / HERE | OSM routing (decoded, not yet tested live) |
| 11 | Logs, analytics, crash reports | Even, Firebase | none |
| 12 | Account, device binding | Even | none needed by the direct-BLE paths |
| 13 | Firmware OTA | Even CDN | pin a known version; flash archived images ourselves |
| 14 | Ring (R1) health and gestures | Even health API | ring pairing not yet reverse-engineered |

**Paths to a phone/cloud-free stack**
- **Enterprise SDK** (Apache-2.0, `github.com/even-realities/enterprise_sdk`) ✅. This is the sanctioned route.
  - It gives display, input, raw mic, IMU and OTA access with no Even account or servers at runtime.
  - It needs firmware ≥ 2.5.0 and a per-serial license, signed and verified on the glasses; there are 3 free dev licenses.
  - The consumer app's ToS forbids reverse engineering, so this is the clean path.
- **Direct BLE from Linux** ✅. `ithinkthisiscool/even-g2-protocol` and `open-g2-hub` (Python, offline) already do pages, mic,
  IMU, the Even AI wake flow with your own ASR/LLM, and dashboard feeds. This fits the laptop/Pi side of whisperer.
- **Full replacement** ✅: Faceclaw (Android) + g2flash custom firmware. The catch is that an official-app update wipes it.

## Open questions (need dynamic analysis)
- Which ASR provider each language/region actually gets, the Qwen URL, and the lifetime of the delivered keys.
- The audio-sampling `ratio` and the consent defaults on a fresh install.
- Whether the Conversate websocket carries only text.
- Which LLM sits behind Even AI.
- Whether any audio buffered before the phone's ENTER (after a wake word) gets sent.
- Whether the "Hey Even" DSP keeps any audio.
- What a wire capture shows. It needs a rooted Android with the CA in the system store plus mitmproxy (WireGuard mode), and reFlutter/Frida
  for Flutter's TLS stack. Root must be hidden from Jiagu. No certificate pinning was found in the app code.
  The alternative is to skip the Even app entirely and observe the BLE side only.
