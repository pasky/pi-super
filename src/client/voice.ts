/**
 * Voice mode: a WebRTC call with a realtime speech model that delegates all real work
 * to the meta agent ("eco" pattern — the voice model never touches the machine).
 *
 * Two backends, same shape:
 *  - codex : ChatGPT/Codex realtime (gpt-live). Work is handed over by the server-side
 *            `delegation.created` event; progress goes back with `delegation.context.append`.
 *  - openai: standard Realtime API. Work arrives as an `ask_super` function call; progress
 *            is injected as conversation items.
 * Either way the credential stays on the server: we POST our SDP offer to pi-super, which
 * attaches auth + instructions and returns the answer.
 *
 * If the server has no realtime credential, we fall back to `local`: the browser's own
 * speech recognition + synthesis driving the meta agent directly. Half duplex (it stops
 * listening while it talks) and no barge-in, but it needs no API key and works on Android
 * Chrome today.
 */

import type { MetaApi } from "./meta.js";
import { nativeCall } from "./native-call.js";

export interface VoiceConfig {
	enabled: boolean;
	/** voices a call may ask for (gpt-live only) */
	voices?: string[];
	meta?: boolean;
	provider: "codex" | "openai" | "none" | "local";
	model: string;
	voice: string;
	delegation: "codex" | "tool";
}

export type VoiceState = "idle" | "connecting" | "live" | "error";

export interface VoiceApi {
	config: VoiceConfig | undefined;
	/** the voice the next dial asks for; undefined = the server's default */
	preferredVoice: string | undefined;
	/** direct mode: the next dial is the voice of the pi in this window, not of super */
	target: string | undefined;
	/**
	 * A new speech session inside the same call (the native call, the wake lock and the mute
	 * survive): for when the voice's instructions no longer fit — the chat switched brains.
	 */
	redial(): void;
	/** the server's voice config (cached) */
	loadConfig(): Promise<VoiceConfig>;
	readonly state: VoiceState;
	start(): Promise<void>;
	/**
	 * `clearError` marks an explicit hang-up: a failed dial deliberately *keeps* the error
	 * state so it stays on screen, but then only the user pressing hang up can retire it.
	 */
	stop(opts?: { clearError?: boolean }): void;
	toggleMute(): boolean;
	/** "stop talking" — an explicit interruption, never guessed from VAD */
	hush(): void;
	/**
	 * Feed a spoken update from the meta agent into the live call. `queued` means the call
	 * is up but has nowhere to put it yet (see pushUpdate); `dropped` means nobody is on
	 * the line and the text lives only in the chat.
	 */
	pushUpdate(text: string, kind: string): "sent" | "queued" | "dropped";
	onState?: (state: VoiceState, detail?: string) => void;
	onTranscript?: (role: "user" | "assistant", text: string) => void;
	/**
	 * Words as they are spoken, before onTranscript has the whole turn: the user's turn so far
	 * (turn.done comes ~4 s after the speech), and the voice's reply so far. Each call carries
	 * the whole text so far, not a delta; onTranscript then closes it.
	 */
	onPartial?: (role: "user" | "assistant", text: string) => void;
	/** something worth telling the user that is not a state change (a non-fatal error) */
	onNotice?: (text: string) => void;
	/** the microphone was muted or unmuted from outside the page (a car kit, a watch) */
	onMute?: (muted: boolean) => void;
	/**
	 * Where the call's audio is going, and where it could go. Only the Android wrapper can
	 * answer this — a browser has no say over the route — so in Chrome it never fires.
	 */
	onRoute?: (route: string, routes: string[]) => void;
	/** ask for a route: speaker | earpiece | bluetooth | wired */
	setRoute(route: string): void;
	/** every realtime event, in and out — used by the e2e harness and by ?debug=1 */
	onEvent?: (direction: "in" | "out", ev: Record<string, unknown>) => void;
	/** the remote audio element, once the call is up (lets a test tap the stream) */
	readonly remoteAudio: HTMLAudioElement | undefined;
	/** a user turn the voice model kept to itself was sent to the meta agent anyway */
	onForwarded?: (text: string) => void;
}

const MAX_CHUNK_BYTES = 400;
/** how long ICE may sit in `disconnected` before we call it a dropped call */
const DISCONNECT_GRACE_MS = 6000;
/** redial attempts before we hang up for real */
const MAX_RECONNECT = 5;
/** an error arriving this soon after a hush is our own cancel bouncing, not a call fault */
const HUSH_ERROR_WINDOW_MS = 1500;
/** updates held for a delegation to attach them to; oldest are dropped past this */
const MAX_QUEUED_UPDATES = 10;
/** how long after a user turn ends the voice model has to hand it over itself */
const FORWARD_GRACE_MS = 2500;
/**
 * A forwarded turn is one the voice is answering itself. Its reply goes to the brain right
 * behind the turn (as what was already said), so the turn waits until the voice has finished
 * the sentence — up to this long. The brain has no hurry here: she is being answered.
 */
const FORWARD_QUIET_MAX_MS = 20_000;
/** the same words sent again this soon are a duplicate, whoever sent them */
const DEDUPE_MS = 15_000;
/**
 * Multi-turn user answers (where gpt-live backchannels "mm-hmm" between pauses) are held
 * and prepended when delegation finally opens. Gaps longer than this start a fresh thought.
 */
const PENDING_TURN_GAP_MS = 60_000;
/** total age cap for buffered user turns so stale chatter never leaks into a later request */
const PENDING_TURN_MAX_AGE_MS = 180_000;

/** share of `a`'s words that also occur in `b` (case and punctuation blind) */
export function wordOverlap(a: string, b: string): number {
	const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	const wa = words(a);
	const wb = new Set(words(b));
	return wa.length ? wa.filter((w) => wb.has(w)).length / wa.length : 0;
}

/**
 * Holds user `turn.done` chunks that were not delegated yet (e.g. gpt-live backchanneling
 * "mm-hmm" mid-answer) and prepends them when a delegation finally arrives.
 */
export class TurnBuffer {
	private turns: Array<{ text: string; at: number }> = [];
	constructor(
		private readonly gapMs = PENDING_TURN_GAP_MS,
		private readonly maxAgeMs = PENDING_TURN_MAX_AGE_MS,
	) {}

	private prune(now: number): void {
		const last = this.turns[this.turns.length - 1];
		if (last && now - last.at > this.gapMs) {
			this.turns.length = 0;
			return;
		}
		while (this.turns.length > 0 && now - (this.turns[0]?.at ?? 0) > this.maxAgeMs) {
			this.turns.shift();
		}
	}

	push(text: string, now = Date.now()): void {
		const trimmed = text.trim();
		if (!trimmed || !/[\p{L}\p{N}]/u.test(trimmed)) return;
		this.prune(now);
		this.turns.push({ text: trimmed, at: now });
	}

	/** Drain buffered turns and prepend any pieces not already covered by `delegatedText`. */
	consumeForDelegation(delegatedText: string, now = Date.now()): string {
		const delegated = delegatedText.trim();
		this.prune(now);
		const held = this.turns.splice(0, this.turns.length);
		if (!delegated) return "";
		const carry = held.filter((t) => wordOverlap(t.text, delegated) < 0.8).map((t) => t.text);
		if (carry.length === 0) return delegated;
		return [...carry, delegated].join(" ").replace(/\s+([,.!?])/g, "$1");
	}

	/** Drop everything up to and including a turn that was forwarded directly. */
	dropThrough(text: string): void {
		const idx = this.turns.findIndex((t) => wordOverlap(t.text, text) >= 0.8 && wordOverlap(text, t.text) >= 0.8);
		if (idx >= 0) this.turns.splice(0, idx + 1);
	}

	clear(): void {
		this.turns.length = 0;
	}
}

export interface VoiceOptions {
	/**
	 * Every user turn reaches the meta agent, whether or not the voice model hands it over.
	 *
	 * Simple mode's brain is the one with the memory and the screen. A voice model left to
	 * decide answers what it thinks it knows by reflex ("who is the president?", "how are
	 * you?") — measured on real calls, prompting reduces that but does not end it, and a
	 * turn it keeps is missing from her screen and from the brain's memory for good.
	 */
	forwardEveryTurn?: boolean;
	/**
	 * Give the brain's progress notes to the voice to say, not just as context. The full
	 * app's super narrates plenty of status nobody needs read out; simple mode's brain writes
	 * one only when she would otherwise wait in silence, and then it is the point.
	 */
	speakStatus?: boolean;
	/**
	 * Where the call's microphone comes from instead of getUserMedia: the glasses client
	 * (glasses/) feeds it the glasses mic, which only exists as PCM chunks from the Even app.
	 * Called once per dial; the call stops the stream's tracks when it is done with them.
	 */
	getMic?: () => Promise<MediaStream>;
	/**
	 * Reach the server's voice routes (`/api/voice/config`, `/api/voice/offer?…`): the glasses
	 * client is not served by pi-super, so it adds the server's address and its token.
	 */
	api?: (path: string, init?: RequestInit) => Promise<Response>;
}

interface SpeechRecognitionEventLike {
	resultIndex: number;
	results: ArrayLike<{ isFinal: boolean; 0?: { transcript?: string } }>;
}

interface SpeechRecognitionLike {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
	onerror: ((ev: { error?: string }) => void) | null;
	onend: (() => void) | null;
	onstart: (() => void) | null;
	start(): void;
	stop(): void;
}

function speechRecognitionCtor(): (new () => SpeechRecognitionLike) | undefined {
	const w = window as unknown as Record<string, new () => SpeechRecognitionLike>;
	return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

/** Split into UTF-8-safe chunks the realtime backend will accept. */
function chunk(text: string): string[] {
	const words = text.split(/(\s+)/);
	const out: string[] = [];
	let cur = "";
	for (const w of words) {
		if (new TextEncoder().encode(cur + w).length > MAX_CHUNK_BYTES && cur) {
			out.push(cur);
			cur = w.trimStart();
		} else {
			cur += w;
		}
	}
	if (cur.trim()) out.push(cur);
	return out;
}

export function createVoice(meta: MetaApi, options: VoiceOptions = {}): VoiceApi {
	const callServer = options.api ?? ((path: string, init?: RequestInit) => fetch(path, init));
	let pc: RTCPeerConnection | undefined;
	let dc: RTCDataChannel | undefined;
	let mic: MediaStream | undefined;
	let audio: HTMLAudioElement | undefined;
	let wakeLock: { release(): Promise<void> } | undefined;
	let delegationId: string | undefined;
	/** updates that arrived with no delegation open; flushed by the next one */
	const queuedUpdates: Array<{ text: string; channel: string; at: number }> = [];
	let muted = false;
	let state: VoiceState = "idle";
	let assistantLine = "";
	/** the user's turn so far, from gpt-live's fragments (onPartial) */
	let userLine = "";
	let assistantFlush: ReturnType<typeof setTimeout> | undefined;
	let recognition: SpeechRecognitionLike | undefined;
	let speaking = false;
	let listening = false;
	/** bumped by stop(); an in-flight start() checks it and aborts */
	let generation = 0;
	let reconnectAttempts = 0;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let hushedAt = 0;
	/** the target the current speech session was briefed for (see redial) */
	let briefedFor: string | undefined;
	/** a redial keeps the user's mute: the new microphone must not open behind their back */
	let keepMuted = false;
	/** when the user last finished a turn */
	let lastUserTurnAt = 0;
	/** what reached the meta agent lately and how: hand-offs, and turns we forwarded ourselves */
	const sent: Array<{ text: string; at: number; by: "voice" | "us" }> = [];
	/** user turns heard while gpt-live was only backchanneling, waiting for the delegation */
	const pendingTurns = new TurnBuffer();
	/** sends the same words twice within DEDUPE_MS, whoever sent them first? */
	const duplicate = (text: string): boolean =>
		sent.some((s) => Date.now() - s.at < DEDUPE_MS && wordOverlap(text, s.text) >= 0.8 && wordOverlap(s.text, text) >= 0.8);
	const remember = (text: string, by: "voice" | "us"): void => {
		const now = Date.now();
		while (sent.length > 0 && now - (sent[0]?.at ?? 0) > 60_000) sent.shift();
		sent.push({ text, at: now, by });
	};
	/** the mute state the OS last told us about, applied as soon as there is a mic to apply it to */
	let systemMuted: boolean | undefined;

	const api: VoiceApi = {
		config: undefined,
		preferredVoice: undefined,
		target: undefined,
		redial,
		loadConfig,
		get state() {
			return state;
		},
		get remoteAudio() {
			return audio;
		},
		start,
		stop,
		toggleMute,
		hush,
		pushUpdate,
		setRoute: (route: string) => nativeCall.setRoute(route),
	};

	function setState(next: VoiceState, detail?: string): void {
		state = next;
		api.onState?.(next, detail);
	}

	function sendEvent(ev: Record<string, unknown>): void {
		if (dc?.readyState !== "open") return;
		dc.send(JSON.stringify(ev));
		api.onEvent?.("out", ev);
	}

	async function loadConfig(): Promise<VoiceConfig> {
		if (api.config) return api.config;
		const res = await callServer("/api/voice/config");
		if (!res.ok) throw new Error(`voice config: ${res.status} ${res.statusText}`);
		const cfg = (await res.json()) as VoiceConfig;
		// no meta agent => nothing to delegate to, so no fallback either; and browser speech
		// would listen to the phone, not to the microphone we were given
		if (!cfg.enabled && cfg.meta !== false && !options.getMic && speechRecognitionCtor()) {
			cfg.provider = "local";
			cfg.enabled = true;
			cfg.delegation = "tool";
		}
		api.config = cfg;
		return cfg;
	}

	async function start(): Promise<void> {
		if (state === "connecting" || state === "live") return;
		reconnectAttempts = 0;
		await connect();
	}

	/** One dial attempt. `start()` owns the entry guard; reconnects re-enter here. */
	async function connect(): Promise<void> {
		const gen = ++generation;
		const stale = () => gen !== generation;
		setState("connecting", reconnectAttempts ? `reconnecting (${reconnectAttempts}/${MAX_RECONNECT})` : undefined);
		try {
			const cfg = await loadConfig();
			if (!cfg.enabled) throw new Error("voice not configured on the server");
			// loadConfig() may have been a network round trip; the user could have hung up in it
			if (stale()) return;
			// In the Android wrapper this makes the OS treat what follows as a phone call
			// (bluetooth HFP, music pauses, headset hang-up). Before getUserMedia, because the
			// audio route is decided when the mic opens. A no-op in a plain browser.
			const token = await nativeCall.begin();
			if (stale()) {
				// only our own attempt: by now the token may belong to a call that replaced us
				nativeCall.end(token);
				return;
			}
			if (cfg.provider === "local") {
				startLocal();
				return;
			}

			const stream = options.getMic
				? await options.getMic()
				: await navigator.mediaDevices.getUserMedia({
						audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
					});
			if (stale()) {
				for (const t of stream.getTracks()) t.stop();
				return;
			}
			mic = stream;
			// a muted call stays muted through a redial: the new track must not carry a word first
			if (keepMuted) for (const t of stream.getAudioTracks()) t.enabled = false;
			pc = new RTCPeerConnection();
			pc.oniceconnectionstatechange = () => {
				if (!pc || stale()) return;
				const ice = pc.iceConnectionState;
				if (ice === "connected" || ice === "completed") {
					clearGrace();
					reconnectAttempts = 0;
					return;
				}
				// `disconnected` is usually a passing blip — a tunnel, a wifi/5G handover. Let
				// ICE try to heal itself before we tear a working call down.
				if (ice === "disconnected") {
					if (!graceTimer) {
						graceTimer = setTimeout(() => {
							graceTimer = undefined;
							if (pc && !stale() && pc.iceConnectionState === "disconnected") scheduleReconnect("connection lost");
						}, DISCONNECT_GRACE_MS);
					}
					return;
				}
				if (ice === "failed") {
					clearGrace();
					scheduleReconnect("connection failed");
				}
			};
			pc.ontrack = (ev) => {
				if (!audio) {
					audio = document.createElement("audio");
					audio.autoplay = true;
					audio.setAttribute("playsinline", "");
					document.body.append(audio);
				}
				audio.srcObject = ev.streams[0] ?? new MediaStream([ev.track]);
				void audio.play().catch(() => {});
			};
			// addTrack already creates the sendrecv audio transceiver — adding another
			// would put a second m-line in the offer.
			for (const track of mic.getTracks()) pc.addTrack(track, mic);

			dc = pc.createDataChannel("oai-events");
			dc.onmessage = (ev) => {
				const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
				api.onEvent?.("in", msg);
				onEvent(msg);
			};

			const offer = await pc.createOffer();
			await pc.setLocalDescription(offer);
			await iceComplete(pc);

			const query = new URLSearchParams();
			if (api.preferredVoice) query.set("voice", api.preferredVoice);
			briefedFor = api.target;
			if (briefedFor) query.set("target", briefedFor);
			const res = await callServer(`/api/voice/offer${query.size ? `?${query}` : ""}`, {
				method: "POST",
				headers: { "content-type": "application/sdp" },
				body: pc.localDescription?.sdp ?? offer.sdp ?? "",
			});
			if (!res.ok) {
				const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
				throw new Error(err.error ?? `offer rejected (${res.status})`);
			}
			const answer = await res.text();
			if (stale()) return;
			await pc.setRemoteDescription({ type: "answer", sdp: answer });
			if (stale()) {
				stop();
				return;
			}

			await keepAwake();
			nativeCall.active();
			setState("live");
			applySystemMute();
			if (keepMuted) {
				keepMuted = false;
				api.onMute?.(applyMute(true));
			}
			// the chat switched brains while this dial was under way
			if (api.target !== briefedFor) redial();
		} catch (err) {
			if (stale()) return;
			// Mid-reconnect we keep trying: the mic may simply be held by a real phone call,
			// and getUserMedia will start working again the moment that call ends.
			if (reconnectAttempts > 0) {
				scheduleReconnect(String((err as Error).message));
				return;
			}
			setState("error", String((err as Error).message));
			stop();
		}
	}

	/**
	 * Only from a call that is up: an attempt still in flight has its own stale-checks that
	 * would hang up the call that replaced it, so connect() redials itself once it lands.
	 */
	function redial(): void {
		// Whatever the transport is doing, the conversation changed: updates held for the old
		// brain must not be told by the new voice, and the same words said to the new brain
		// are not a duplicate of what the old one heard.
		queuedUpdates.length = 0;
		sent.length = 0;
		if (state !== "live") return;
		keepMuted = isMuted();
		if (reconnectTimer) clearTimeout(reconnectTimer);
		reconnectTimer = undefined;
		reconnectAttempts = 0;
		teardown();
		void connect();
	}

	function clearGrace(): void {
		if (graceTimer) clearTimeout(graceTimer);
		graceTimer = undefined;
	}

	/**
	 * Drop the transport and redial after a backoff. The meta agent lives on the server and
	 * is untouched by this, so super keeps its memory across the blip; only the speech
	 * model's own short-term context is lost.
	 */
	function scheduleReconnect(reason: string): void {
		if (reconnectTimer) return;
		if (reconnectAttempts >= MAX_RECONNECT) {
			setState("error", reason);
			stop();
			return;
		}
		const gen = generation;
		const wait = Math.min(1000 * 2 ** reconnectAttempts, 8000);
		reconnectAttempts++;
		// the user's mute belongs to the call, not to the transport that just dropped
		if (isMuted()) keepMuted = true;
		teardown();
		setState("connecting", `reconnecting (${reconnectAttempts}/${MAX_RECONNECT})`);
		reconnectTimer = setTimeout(() => {
			reconnectTimer = undefined;
			if (gen !== generation) return; // hung up or restarted while we waited
			void connect();
		}, wait);
	}

	/**
	 * "Stop talking." Deliberate and user-initiated only — we never cancel the model on our
	 * own guess that speech started, because super talking over you is often the right call.
	 */
	function hush(): void {
		if (state !== "live") return;
		hushedAt = Date.now();
		// local mode: cancel() fires the utterance's onend, which resumes listening
		if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
		if (api.config?.provider === "local") return;
		sendEvent({ type: "response.cancel" });
		sendEvent({ type: "output_audio_buffer.clear" });
		// the server stops sending immediately, but a jitter-buffer tail is already local
		if (audio) {
			audio.muted = true;
			setTimeout(() => {
				if (audio) audio.muted = false;
			}, 300);
		}
	}

	function iceComplete(peer: RTCPeerConnection): Promise<void> {
		if (peer.iceGatheringState === "complete") return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				if (peer.iceGatheringState === "complete") {
					peer.removeEventListener("icegatheringstatechange", done);
					resolve();
				}
			};
			peer.addEventListener("icegatheringstatechange", done);
			// don't wait forever for a straggling relay candidate
			setTimeout(resolve, 2000);
		});
	}

	async function keepAwake(): Promise<void> {
		// In the Android wrapper the call is a real call: a foreground service keeps it alive
		// with the screen off, so holding the screen on would only be a flat battery. In a
		// browser the wake lock *is* the mechanism — a backgrounded tab gets suspended.
		if (!nativeCall.available) {
			// a redial comes through here again; the lock it already holds must not leak
			void wakeLock?.release().catch(() => {});
			try {
				wakeLock = await (
					navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }
				).wakeLock?.request("screen");
			} catch {
				/* not fatal */
			}
		}
		if ("mediaSession" in navigator) {
			navigator.mediaSession.metadata = new MediaMetadata({ title: "super", artist: "pi-super" });
			navigator.mediaSession.playbackState = "playing";
			// A headset / steering-wheel button press arrives as play-pause. Mapping it to
			// "shut up" gives the one interruption that needs no screen at all.
			navigator.mediaSession.setActionHandler("pause", () => hush());
			navigator.mediaSession.setActionHandler("play", () => {
				navigator.mediaSession.playbackState = "playing";
			});
			navigator.mediaSession.setActionHandler("stop", () => stop());
		}
	}

	// ------------------------------------------------------------- local fallback

	function startLocal(): void {
		const Ctor = speechRecognitionCtor();
		if (!Ctor) throw new Error("this browser has no speech recognition");
		const recog = new Ctor();
		recog.continuous = true;
		recog.interimResults = true;
		recog.lang = navigator.language || "en-US";
		recog.onresult = (ev: SpeechRecognitionEventLike) => {
			for (let i = ev.resultIndex; i < ev.results.length; i++) {
				const result = ev.results[i];
				if (!result?.isFinal) continue;
				const text = result[0]?.transcript?.trim();
				if (!text) continue;
				api.onTranscript?.("user", text);
				meta.send(text, "voice");
			}
		};
		recog.onerror = (ev: { error?: string }) => {
			if (ev.error === "no-speech" || ev.error === "aborted") return;
			setState("error", `speech: ${ev.error ?? "unknown"}`);
			stop();
		};
		// Chrome ends recognition on its own every so often; keep it alive.
		recog.onend = () => {
			listening = false;
			if (state === "live" && !speaking && !muted) {
				try {
					recog.start();
				} catch {
					/* already starting */
				}
			}
		};
		recog.onstart = () => {
			listening = true;
		};
		recognition = recog;
		if (keepMuted) muted = true;
		else recog.start();
		void keepAwake();
		nativeCall.active();
		setState("live");
		applySystemMute();
		if (keepMuted) {
			keepMuted = false;
			api.onMute?.(applyMute(true));
		}
	}

	function speakLocal(text: string): void {
		speaking = true;
		try {
			recognition?.stop();
		} catch {
			/* ignore */
		}
		const utter = new SpeechSynthesisUtterance(text);
		utter.lang = navigator.language || "en-US";
		const resume = () => {
			// more queued utterances: stay in "speaking" until the queue drains
			if (speechSynthesis.speaking || speechSynthesis.pending) return;
			speaking = false;
			if (state !== "live" || muted || listening) return;
			try {
				recognition?.start();
			} catch {
				/* already running */
			}
		};
		utter.onend = resume;
		utter.onerror = resume;
		api.onTranscript?.("assistant", text);
		speechSynthesis.speak(utter);
	}

	/** Drop the transport but keep the call's identity — used by reconnect and by stop(). */
	function teardown(): void {
		clearGrace();
		listening = false;
		// the mic itself is going away, so nothing is muted any more
		muted = false;
		if (recognition) {
			recognition.onend = null;
			// a final result from the old session would be sent to whatever the chat is now
			recognition.onresult = null;
			try {
				recognition.stop();
			} catch {
				/* ignore */
			}
			recognition = undefined;
		}
		speaking = false;
		if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
		if (dc) {
			dc.onmessage = null;
			dc.close();
			dc = undefined;
		}
		if (pc) {
			// silence the handlers first: closing the peer fires them one last time
			pc.oniceconnectionstatechange = null;
			pc.ontrack = null;
			pc.close();
			pc = undefined;
		}
		for (const t of mic?.getTracks() ?? []) t.stop();
		mic = undefined;
		if (audio) {
			audio.srcObject = null;
			audio.muted = false;
		}
		// a redial is a new realtime session, so the old delegation handle is void
		delegationId = undefined;
		userLine = "";
		pendingTurns.clear();
	}

	function stop(opts?: { clearError?: boolean }): void {
		generation++;
		// a reconnect keeps held updates (same call, same conversation); hanging up does not
		queuedUpdates.length = 0;
		keepMuted = false;
		if (reconnectTimer) clearTimeout(reconnectTimer);
		reconnectTimer = undefined;
		reconnectAttempts = 0;
		teardown();
		// The car kit's mute belongs to the *call*, which outlives a reconnect — forgetting it
		// in teardown() would hand the next transport a live microphone the user had muted.
		systemMuted = undefined;
		// the native call spans reconnects too — only a real hang-up retires it
		nativeCall.end();
		// the wake lock spans reconnects, so it is only released on a real hang-up
		void wakeLock?.release().catch(() => {});
		wakeLock = undefined;
		if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none";
		if (state !== "error" || opts?.clearError) setState("idle");
	}

	function toggleMute(): boolean {
		const next = applyMute(!isMuted());
		nativeCall.setMuted(next);
		return next;
	}

	function applySystemMute(): void {
		if (systemMuted === undefined || state !== "live" || systemMuted === isMuted()) return;
		api.onMute?.(applyMute(systemMuted));
	}

	function isMuted(): boolean {
		if (api.config?.provider === "local") return muted;
		const track = mic?.getAudioTracks()[0];
		return track ? !track.enabled : false;
	}

	/** Put the microphone in the requested state and report where it ended up. */
	function applyMute(next: boolean): boolean {
		if (api.config?.provider === "local") {
			muted = next;
			try {
				if (muted) recognition?.stop();
				else if (!speaking) recognition?.start();
			} catch {
				/* transitional state; onend will settle it */
			}
			return muted;
		}
		const track = mic?.getAudioTracks()[0];
		if (!track) return false;
		track.enabled = !next;
		return next;
	}

	// ------------------------------------------------------------ realtime events

	function onEvent(ev: Record<string, unknown>): void {
		switch (ev.type) {
			// --- codex delegation contract -------------------------------------
			case "delegation.created": {
				const item = ev.item as { id?: string; content?: Array<{ text?: string }> } | undefined;
				const raw = (item?.content ?? [])
					.map((c) => c.text ?? "")
					.join(" ")
					.trim();
				delegationId = item?.id;
				flushQueued();
				// Prepend earlier user chunks from the same answer if gpt-live only backchanneled
				// through them and attached just the final tail to the delegation.
				const text = raw ? pendingTurns.consumeForDelegation(raw) : "";
				// no onTranscript here: turn.done already reported what the user said, and the
				// delegated text is a paraphrase of it. gpt-live sometimes hands the same turn
				// over twice, or late, after we already forwarded it.
				if (text && !duplicate(text) && !duplicate(raw)) meta.send(text, "voice");
				if (text) remember(text, "voice");
				if (raw && raw !== text) remember(raw, "voice");
				break;
			}
			// --- standard realtime function calling ----------------------------
			case "response.output_item.done": {
				const item = ev.item as { type?: string; name?: string; call_id?: string; arguments?: string } | undefined;
				if (item?.type !== "function_call" || item.name !== "ask_super") break;
				let request = "";
				try {
					request = (JSON.parse(item.arguments ?? "{}") as { request?: string }).request ?? "";
				} catch {
					/* ignore */
				}
				if (request) {
					api.onTranscript?.("user", request);
					meta.send(request, "voice");
				}
				sendEvent({
					type: "conversation.item.create",
					item: {
						type: "function_call_output",
						call_id: item.call_id,
						output: JSON.stringify({ status: "working", note: "super will report back; do not wait" }),
					},
				});
				sendEvent({ type: "response.create" });
				break;
			}
			// --- transcripts: gpt-live (V3) ------------------------------------
			// Both sides arrive as small fragments in `item.text`; the user's turn is
			// summed up for us in turn.done, the assistant's is not, so we debounce it.
			case "input_transcript.added":
				// turn.done has the whole turn, but ~4 s late: the fragments are for showing it live
				userLine += (ev.item as { text?: string } | undefined)?.text ?? "";
				if (userLine.trim()) api.onPartial?.("user", userLine.trim());
				break;
			case "turn.done": {
				const turn = ev.turn as { role?: string; transcript?: string } | undefined;
				const text = turn?.transcript?.trim();
				if (turn?.role === "user") userLine = "";
				if (!text || turn?.role !== "user") break;
				api.onTranscript?.("user", text);
				if (api.config?.delegation === "codex") {
					// gpt-live often opens delegation.created a beat before turn.done arrives;
					// only buffer chunks that have not already been delivered to the agent.
					const alreadySent = sent.some((s) => Date.now() - s.at < DEDUPE_MS && wordOverlap(text, s.text) >= 0.8);
					if (!alreadySent) pendingTurns.push(text);
					if (options.forwardEveryTurn) forwardUnlessDelegated(text);
				}
				break;
			}
			case "output_transcript.added": {
				const item = ev.item as { text?: string } | undefined;
				assistantLine += item?.text ?? "";
				if (assistantLine.trim()) api.onPartial?.("assistant", assistantLine.trim());
				if (assistantFlush) clearTimeout(assistantFlush);
				assistantFlush = setTimeout(() => {
					assistantFlush = undefined;
					const text = assistantLine.trim();
					assistantLine = "";
					if (text) api.onTranscript?.("assistant", text);
				}, 1200);
				break;
			}
			// --- transcripts: standard Realtime names --------------------------
			case "response.output_audio_transcript.delta":
				assistantLine += String(ev.delta ?? "");
				break;
			case "response.output_audio_transcript.done":
				api.onTranscript?.("assistant", String(ev.transcript ?? assistantLine));
				assistantLine = "";
				break;
			case "conversation.item.input_audio_transcription.completed":
				api.onTranscript?.("user", String(ev.transcript ?? ""));
				break;
			case "error":
				// Our own hush bouncing back ("no active response", or an event this backend
				// does not know) must not present itself as a broken call.
				if (Date.now() - hushedAt < HUSH_ERROR_WINDOW_MS) break;
				// A protocol-level error does not end the session: the call is still up and the
				// user can keep talking. Flipping to `error` here wedged it instead — the UI
				// said "error" over a live call, and main.ts's dialFailed then refused to
				// redial until an explicit hang-up. Only the transport (ICE) decides the call
				// is dead; everything else is a notice.
				api.onNotice?.(`voice: ${JSON.stringify(ev.error ?? ev).slice(0, 200)}`);
				break;
		}
	}

	/**
	 * Hand the turn to the meta agent ourselves if the voice model has not within a moment.
	 * A hand-off counts if it came after the previous turn ended: gpt-live often opens it a
	 * beat *before* reporting the turn that caused it. The answer still reaches the call —
	 * as an update on the last hand-off the model did open (or the next one).
	 */
	function forwardUnlessDelegated(text: string): void {
		const since = lastUserTurnAt;
		lastUserTurnAt = Date.now();
		const gen = generation;
		const until = Date.now() + FORWARD_GRACE_MS + FORWARD_QUIET_MAX_MS;
		const attempt = (): void => {
			if (gen !== generation) return;
			// A hand-off counts only if it carries her words: one has been seen to deliver a
			// single stray letter ("j") for a whole sentence.
			const carried = sent.some((s) => s.by === "voice" && s.at > since && wordOverlap(text, s.text) >= 0.5);
			if (carried || duplicate(text)) return;
			// still mid-sentence: its reply must reach the server before her turn does
			if ((assistantFlush || assistantLine.trim()) && Date.now() < until) {
				setTimeout(attempt, 300);
				return;
			}
			pendingTurns.dropThrough(text);
			remember(text, "us");
			meta.send(text, "forwarded");
			api.onForwarded?.(text);
		};
		setTimeout(attempt, FORWARD_GRACE_MS);
	}

	/** Send one update as context on the delegation that is currently open. */
	function appendToDelegation(text: string, channel: string): void {
		for (const part of chunk(text)) {
			sendEvent({
				type: "delegation.context.append",
				delegation_item_id: delegationId,
				channel,
				content: [{ type: "input_text", text: part }],
			});
		}
	}

	function flushQueued(): void {
		if (!delegationId || queuedUpdates.length === 0) return;
		const held = queuedUpdates.splice(0, queuedUpdates.length);
		for (const u of held) {
			// The model would otherwise relay it as the answer to whatever she just said.
			const secs = Math.round((Date.now() - u.at) / 1000);
			const age = secs >= 120 ? `${Math.round(secs / 60)} minutes` : `${secs} seconds`;
			appendToDelegation(
				`Earlier update from super, held for ${age} because it could not reach you; it answers something she said before, not her latest words, so introduce it as such: ${u.text}`,
				u.channel,
			);
		}
	}

	/** Route a `speak()` from the meta agent into the live call. */
	function pushUpdate(text: string, kind: string): "sent" | "queued" | "dropped" {
		// No call: the text is in the chat, and the next dial's instructions tell the voice
		// to ask super for a catch-up, so it is not lost — just not spoken.
		if (state !== "live" || !text.trim()) return "dropped";
		if (api.config?.provider === "local") {
			speakLocal(text);
			return "sent";
		}
		const channel = kind === "status" && !options.speakStatus ? "commentary" : "speakable";
		if (api.config?.delegation === "codex") {
			// gpt-live only accepts our updates as context on a delegation *it* opened. Before
			// the first user turn of a call there is none (a redial voids the old handle), and
			// the Realtime-API events below are not part of this protocol — sending them there
			// dropped the update and answered with an error. Hold it for the next delegation,
			// which the catch-up request at the start of a call opens almost immediately.
			if (!delegationId) {
				queuedUpdates.push({ text, channel, at: Date.now() });
				if (queuedUpdates.length > MAX_QUEUED_UPDATES) queuedUpdates.shift();
				return "queued";
			}
			appendToDelegation(text, channel);
			return "sent";
		}
		sendEvent({
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "system",
				content: [{ type: "input_text", text: `Update from super, relay it to the user: ${text}` }],
			},
		});
		sendEvent({ type: "response.create" });
		return "sent";
	}

	// A hang-up from the car/headset/notification ends the call here too. The native side
	// has already dropped its own call by then, so stop() finds nothing left to end.
	nativeCall.onDisconnect = () => {
		if (state !== "idle") stop({ clearError: true });
	};
	nativeCall.onNotice = (text) => api.onNotice?.(text);
	// The mute a car kit or a watch applies is the system's; only we can act on it, since
	// nothing outside this page can silence a WebRTC track. The first route event usually
	// arrives while we are still dialling, when there is no track to mute yet — so remember
	// it and apply it the moment there is one, or a call that started muted goes out live.
	nativeCall.onRoute = (route, routes, muted) => {
		systemMuted = muted;
		applySystemMute();
		api.onRoute?.(route, routes);
	};

	return api;
}
