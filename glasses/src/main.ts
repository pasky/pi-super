/**
 * pi-super on the Even G2: a voice call with super, heard through the glasses mic, with the
 * conversation on the glasses display (docs/glasses.md, "v1").
 *
 * The call is src/client/voice.ts unchanged — WebRTC to gpt-live, the offer proxied by
 * pi-super, the work delegated to super over its chat socket — with the glasses mic fed in
 * as its microphone (pcm.ts) and the glasses token instead of a passkey. Replies play from
 * the phone.
 *
 * Glasses: long press = call / hang up, tap = hush, double tap = exit.
 */
import {
	AudioInputSource,
	CreateStartUpPageContainer,
	type EvenAppBridge,
	OsEventTypeList,
	TextContainerProperty,
	TextContainerUpgrade,
	waitForEvenAppBridge,
} from "@evenrealities/even_hub_sdk";
import { measureTextWrap } from "@evenrealities/pretext";
import type { MetaState } from "../../src/client/meta.js";
import { createVoice, type VoiceApi, type VoiceState } from "../../src/client/voice.js";
import { Hud } from "./hud.js";
import { createMetaSocket, type GlassesMeta } from "./meta-socket.js";
import { GlassesMic, type SpeakerRole } from "./pcm.js";

/**
 * The installed plugin is a loader (shell/index.html) that runs this code straight from the
 * pi-super server, so the server it came from is the one to talk to.
 */
const FALLBACK_SERVER = "https://machine.taila84aa1.ts.net";
/** ms since the plugin was launched (the loader's page load) until this code ran */
const codeAt = performance.now();
const DEFAULT_SERVER = new URL(import.meta.url).protocol === "https:" ? new URL(import.meta.url).origin : FALLBACK_SERVER;
/** one full-screen text container: 576×288, 4 px padding, 27 px lines */
const SCREEN = { width: 576, height: 288, padding: 4 };
const LINE_PX = 27;
const MAX_LINES = Math.floor((SCREEN.height - 2 * SCREEN.padding) / LINE_PX);
/** the screen is redrawn at most this often (each upgrade is a BLE round trip) */
const RENDER_MS = 150;
/** no PCM for this long while a call is up: the mic is reopened */
const MIC_SILENT_MS = 3000;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const phoneHud = $<HTMLPreElement>("hud");
const diagEl = $<HTMLPreElement>("diag");
const serverIn = $<HTMLInputElement>("server");
const tokenIn = $<HTMLInputElement>("token");
const selfOnlyIn = $<HTMLInputElement>("selfonly");

// ------------------------------------------------------------------ the bridge

/**
 * In a plain browser (development) there is no Even app: the phone's own mic then stands in.
 * In an Android WebView (the Even app) the bridge is waited for however long it takes —
 * giving up there would quietly put the call on the phone's mic.
 */
const inWebView = /; wv\)/.test(navigator.userAgent);
const bridge: EvenAppBridge | undefined = inWebView
	? await waitForEvenAppBridge()
	: await Promise.race([waitForEvenAppBridge(), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2500))]);

async function load(key: string): Promise<string> {
	if (bridge) return (await bridge.getLocalStorage(key).catch(() => "")) ?? "";
	return localStorage.getItem(`pisuper.${key}`) ?? "";
}
async function save(key: string, value: string): Promise<void> {
	if (bridge) await bridge.setLocalStorage(key, value);
	else localStorage.setItem(`pisuper.${key}`, value);
}

// ------------------------------------------------------------------ the screen

/** a text container takes at most this much (the simulator enforces 999 bytes) */
const MAX_BYTES = 990;
const utf8 = new TextEncoder();
const hud = new Hud(
	(text) => utf8.encode(text).length <= MAX_BYTES && measureTextWrap(text, SCREEN.width - 2 * SCREEN.padding).lineCount <= MAX_LINES,
);
let pageUp = false;
let sent = "";
let sending = false;
let renderTimer: ReturnType<typeof setTimeout> | undefined;

function render(): void {
	if (renderTimer) return;
	renderTimer = setTimeout(flush, RENDER_MS);
}

async function flush(): Promise<void> {
	renderTimer = undefined;
	hud.status = statusLine();
	const text = hud.render();
	phoneHud.textContent = text;
	if (!bridge || !pageUp || text === sent) return;
	// one upgrade at a time: they are BLE round trips, and a queue of stale ones is lag
	if (sending) {
		render();
		return;
	}
	sending = true;
	sent = text;
	try {
		const ok = await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: "hud", content: text }));
		// not drawn: the next render must try again rather than think it is on screen
		if (!ok) sent = "";
	} catch {
		sent = "";
	} finally {
		sending = false;
	}
}

async function createPage(): Promise<void> {
	if (!bridge) return;
	const screen = new TextContainerProperty({
		xPosition: 0,
		yPosition: 0,
		width: SCREEN.width,
		height: SCREEN.height,
		borderWidth: 0,
		borderColor: 5,
		paddingLength: SCREEN.padding,
		containerID: 1,
		containerName: "hud",
		content: "pi-super",
		isEventCapture: 1,
	});
	const created = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum: 1, textObject: [screen] }));
	diag.page = `created ${String(created)}`;
	// where a slow start goes: fetching the code (loader → here) or the rest (bridge, page)
	diag.boot = `code ${(codeAt / 1000).toFixed(1)} s, page ${(performance.now() / 1000).toFixed(1)} s after launch`;
	pageUp = true;
	render();
}

// ------------------------------------------------------------------ state

let server = DEFAULT_SERVER;
let token = "";
let meta: GlassesMeta | undefined;
let voice: VoiceApi | undefined;
let callState: VoiceState = "idle";
let callDetail = "";
let netUp = false;
let netDetail = "connecting";
let agent: MetaState | undefined;
/** the tool super is running right now, for the status line */
let tool = "";
let captionId = 0;
/** the entries a turn still being spoken is shown in (showVoice) */
let userKey: string | undefined;
let voiceKey: string | undefined;
let hushedAt = 0;
const HUSH_SHOWN_MS = 2000;
const mic = new GlassesMic();
let micOn = false;
let micOpenedAt = 0;
let micRestarts = 0;
const diag: Record<string, string> = {};

function statusLine(): string {
	if (!token) return "pi-super: set the token in the Even app";
	const call =
		callState === "live" ? "● LIVE" : callState === "connecting" ? `◌ ${callDetail || "calling"}` : callState === "error" ? `✕ ${callDetail}` : "○ hold to call";
	const brain = !netUp ? `server ${netDetail}` : agent?.busy ? (tool ? `super: ${tool}` : "super working") : "";
	const hushed = Date.now() - hushedAt < HUSH_SHOWN_MS ? "hushed" : "";
	return [call, hushed, brain].filter(Boolean).join("  ").slice(0, 60);
}

// ------------------------------------------------------------------ the mic

async function openMic(): Promise<void> {
	if (!bridge) return;
	micOpenedAt = Date.now();
	micOn = true;
	const ok = await bridge.audioControl(true, AudioInputSource.Glasses).catch((err: unknown) => String(err));
	diag.micOpen = `${String(ok)} at ${new Date().toLocaleTimeString()}`;
}

const calling = (): boolean => callState === "live" || callState === "connecting";

function closeMic(): void {
	mic.close();
	if (!bridge || !micOn) return;
	micOn = false;
	void bridge.audioControl(false).catch(() => {});
}

// ------------------------------------------------------------------ the call

function setup(): void {
	voice?.stop({ clearError: true });
	meta?.close();
	voice = undefined;
	meta = undefined;
	hud.clear();
	if (!token) {
		render();
		return;
	}
	const base = server.replace(/\/+$/, "");
	const auth = token;
	const m = createMetaSocket(base, auth);
	const v = createVoice(m, {
		api: (path, init) => {
			const headers = new Headers(init?.headers);
			headers.set("authorization", `Bearer ${auth}`);
			return fetch(base + path.replace(/^\/api\/voice\//, "/api/glasses/voice/"), { ...init, headers });
		},
		getMic: bridge
			? async () => {
					const stream = mic.open();
					await openMic();
					return stream;
				}
			: undefined,
	});
	m.onConnection = (up, detail) => {
		netUp = up;
		netDetail = detail ?? (up ? "up" : "down");
		render();
	};
	m.onInit = (transcript) => {
		hud.clear();
		// enough history to scroll back through (swipe up)
		for (const item of transcript.slice(-40)) {
			const entry = Hud.fromItem(item);
			if (entry) hud.upsert(entry);
		}
		render();
	};
	m.onItem = (item) => {
		if (item.kind === "tool") tool = item.result === undefined ? (item.name ?? "") : "";
		// during a call super's speak() comes back as what the voice actually said (onTranscript)
		if (item.kind === "speak" && callState !== "idle" && callState !== "error") return;
		const entry = Hud.fromItem(item);
		if (entry) hud.upsert(entry);
		render();
	};
	m.onState = (s) => {
		agent = s;
		if (!s?.busy) tool = "";
		render();
	};
	m.onSpeak = ({ message, kind }) => {
		v.pushUpdate(message, kind);
	};
	v.onState = (s, detail) => {
		callState = s;
		callDetail = detail ?? "";
		if (s === "idle" || s === "error") {
			closeMic();
			routeReply(undefined);
		}
		if (s === "live") setTimeout(checkReplyAudio, 300);
		$("call").textContent = s === "idle" || s === "error" ? "Call super" : "Hang up";
		render();
	};
	// A call made from the phone app (in the car a real call through the hands-free, which the
	// plugin's own call cannot be) shows here like our own, unless we are in a call ourselves.
	m.onVoice = (role, text) => {
		if (!calling()) showVoice(role, text);
	};
	v.onTranscript = (role, text) => {
		m.logVoice(role, text);
		showVoice(role, text);
	};
	// the words as they are spoken, rather than all at once a few seconds after the turn
	v.onPartial = (role, text) => showVoice(role, text, true);

	function showVoice(role: "user" | "assistant", text: string, partial = false): void {
		// a partial and the final text of the same turn are one entry, updated in place
		const key = role === "user" ? (userKey ??= `v${++captionId}`) : (voiceKey ??= `v${++captionId}`);
		if (!partial) {
			if (role === "user") userKey = undefined;
			else voiceKey = undefined;
		}
		// what it heard is worth seeing (was I understood?), and what the voice said too: the
		// reply audio may be inaudible (car, wind) or not playing at all. A written reply from
		// super to the same turn replaces it ("spoken"), the screen is ten lines.
		if (role === "user") {
			// you said something: the screen follows the conversation again
			hud.live();
			hud.upsert({ key, tag: "you: ", text, role: "caption" });
		} else hud.upsert({ key, tag: "super: ", text, role: "spoken" });
		render();
	}
	v.onNotice = (text) => {
		hud.upsert({ key: `n${++captionId}`, tag: "! ", text });
		render();
	};
	meta = m;
	voice = v;
	render();
}

function toggleCall(): void {
	if (!voice) return;
	if (voice.state === "idle" || voice.state === "error") void voice.start();
	else voice.stop({ clearError: true });
}

function hush(): void {
	if (voice?.state !== "live") return;
	voice.hush();
	hushedAt = Date.now();
	// voice.ts unmutes its element 300 ms after a hush; here the reply plays through Web Audio
	setTimeout(() => {
		if (replyStream && voice?.remoteAudio) voice.remoteAudio.muted = true;
	}, 350);
	render();
	setTimeout(render, HUSH_SHOWN_MS + 50);
}

/**
 * Reply audio is an <audio> element voice.ts plays without a user gesture. The lock test
 * showed Web Audio playing that way in the Even WebView; if this element is refused anyway,
 * route the reply through Web Audio instead (the muted element keeps the stream flowing).
 */
/**
 * The reply always plays through Web Audio, never through the <audio> element voice.ts made.
 * In Android WebView a WebRTC <audio> element plays as a voice-communication stream, which
 * without a real call goes to the phone's earpiece: near-silent at home, and in a car (no SCO
 * call up) inaudible. Web Audio plays as media, so it reaches the car over A2DP or the phone's
 * loudspeaker, like the lock test's beeps did. The element stays, muted: Chromium only
 * delivers a remote WebRTC track to Web Audio while it is attached to a playing element.
 */
let replyCtx: AudioContext | undefined;
let replySource: MediaStreamAudioSourceNode | undefined;
let replyStream: MediaStream | undefined;
function checkReplyAudio(): void {
	const el = voice?.remoteAudio;
	if (!el || !(el.srcObject instanceof MediaStream)) {
		diag.reply = el ? "no stream yet" : "no element";
		if (calling()) setTimeout(checkReplyAudio, 1000);
		return;
	}
	const stream = el.srcObject;
	el.muted = true;
	if (el.paused) void el.play().catch(() => {});
	if (stream !== replyStream) routeReply(stream);
	void replyCtx?.resume().catch(() => {});
	diag.reply = `web audio ${replyCtx?.state ?? "?"}${replyRestarts ? `, ${replyRestarts} restarts` : ""}`;
}

/** A context of its own per stream: one whose output clock stalled is not to be trusted again. */
function routeReply(stream: MediaStream | undefined): void {
	replySource?.disconnect();
	replySource = undefined;
	void replyCtx?.close().catch(() => {});
	replyCtx = undefined;
	replyStream = stream;
	replyClock = { at: -1, still: 0 };
	if (!stream) return;
	replyCtx = new AudioContext();
	replySource = replyCtx.createMediaStreamSource(stream);
	replySource.connect(replyCtx.destination);
}

let replyRestarts = 0;
/** the reply context's clock at the last check, and for how many checks it has not moved */
let replyClock = { at: -1, still: 0 };
/**
 * A context whose state says "running" but whose clock has stopped (the output device went
 * away under it, as in the car) plays nothing, ever: rebuild it on the same stream.
 */
function watchReply(): void {
	if (!replyCtx || !replyStream || replyCtx.state !== "running") return;
	const t = replyCtx.currentTime;
	replyClock.still = t === replyClock.at ? replyClock.still + 1 : 0;
	replyClock.at = t;
	if (replyClock.still < 2) return;
	replyRestarts++;
	routeReply(replyStream);
}

// ------------------------------------------------------------------ glasses events

if (bridge) {
	const kind = (e?: { eventType?: OsEventTypeList }) => (e ? (e.eventType ?? OsEventTypeList.CLICK_EVENT) : null);
	bridge.onEvenHubEvent((event) => {
		const audio = event.audioEvent;
		if (audio?.audioPcm) {
			mic.push(audio.audioPcm, (audio.speakerRole as SpeakerRole | undefined) ?? "unknown");
			return;
		}
		const type = kind(event.sysEvent) ?? kind(event.textEvent);
		if (type === null) return;
		diag.lastEvent = OsEventTypeList[type] ?? String(type);
		switch (type) {
			case OsEventTypeList.LONG_PRESS_EVENT:
				toggleCall();
				break;
			case OsEventTypeList.CLICK_EVENT:
				// scrolled back, a tap returns to the latest; otherwise it hushes
				if (hud.scrolledBack) {
					hud.live();
					render();
				} else hush();
				break;
			// swipe: back through earlier messages and forward again
			case OsEventTypeList.SCROLL_TOP_EVENT:
				if (hud.scroll("back")) render();
				break;
			case OsEventTypeList.SCROLL_BOTTOM_EVENT:
				if (hud.scroll("forward")) render();
				break;
			case OsEventTypeList.DOUBLE_CLICK_EVENT:
				// 0 = no "exit?" dialog. Even's store review insists on 1 for a root page, but this
				// plugin is a private beta that never goes through review.
				voice?.stop({ clearError: true });
				void bridge.shutDownPageContainer(0);
				break;
			case OsEventTypeList.SYSTEM_EXIT_EVENT:
			case OsEventTypeList.ABNORMAL_EXIT_EVENT:
				voice?.stop({ clearError: true });
				closeMic();
				break;
		}
	});
}

// ------------------------------------------------------------------ once a second

let lastFrames = 0;
setInterval(() => {
	const now = Date.now();
	const fps = mic.frames - lastFrames;
	lastFrames = mic.frames;
	// the Even app can stop delivering the mic (a notification, Even AI, a reconnect of the
	// glasses) without telling us; the lock test showed reopening brings it back
	if (bridge && calling() && micOn && now - Math.max(mic.lastFrameAt, micOpenedAt) > MIC_SILENT_MS) {
		micRestarts++;
		micOpenedAt = now;
		// unless the call ended while the mic was being closed
		const reopen = () => (calling() && micOn ? openMic() : undefined);
		void bridge.audioControl(false).then(reopen, reopen);
	}
	diag.mic = `${fps}/s, ${mic.frames} frames, ${mic.dropped} dropped, ${micRestarts} restarts; roles self ${mic.roles.self} other ${mic.roles.other} unknown ${mic.roles.unknown}`;
	diag.net = `${netUp ? "up" : "down"} (${netDetail})`;
	diag.call = `${callState}${callDetail ? ` ${callDetail}` : ""}`;
	diag.bridge = bridge ? "Even app" : "none (browser: phone mic)";
	if (calling()) watchReply();
	// the element must stay muted while Web Audio plays the reply (checkReplyAudio)
	if (replyStream && voice?.remoteAudio && !voice.remoteAudio.muted && voice.remoteAudio.srcObject === replyStream) voice.remoteAudio.muted = true;
	diagEl.textContent = Object.entries(diag)
		.map(([k, v]) => `${k}: ${v}`)
		.join("\n");
	// into the server journal every 5 s while a call is up (and once when it ends)
	if (calling() || callState !== lastReportedCall) {
		if (calling() ? ++diagTick % 5 === 0 : true) {
			const el = voice?.remoteAudio;
			meta?.diag({
				...diag,
				micPath: mic.mode,
				micCtx: mic.context ? `${mic.context.state} t=${mic.context.currentTime.toFixed(1)}` : "none",
				replyCtx: replyCtx ? `${replyCtx.state} t=${replyCtx.currentTime.toFixed(1)}` : "none",
				replyEl: el
					? { paused: el.paused, muted: el.muted, volume: el.volume, readyState: el.readyState, t: Math.round(el.currentTime), sinkId: (el as HTMLAudioElement & { sinkId?: string }).sinkId ?? "?" }
					: "none",
				replyTracks: el?.srcObject instanceof MediaStream ? el.srcObject.getAudioTracks().map((t) => `${t.readyState}${t.muted ? " muted" : ""}${t.enabled ? "" : " disabled"}`) : [],
				visible: document.visibilityState,
			});
		}
		lastReportedCall = callState;
	}
	render();
}, 1000);
let diagTick = 0;
let lastReportedCall: VoiceState = "idle";

// ------------------------------------------------------------------ phone UI

$("call").addEventListener("click", toggleCall);
$("hush").addEventListener("click", hush);
$("save").addEventListener("click", () => {
	void (async () => {
		server = serverIn.value.trim() || DEFAULT_SERVER;
		token = tokenIn.value.trim();
		mic.selfOnly = selfOnlyIn.checked;
		await save("server", server);
		await save("token", token);
		await save("selfOnly", mic.selfOnly ? "1" : "");
		setup();
	})();
});
selfOnlyIn.addEventListener("change", () => {
	mic.selfOnly = selfOnlyIn.checked;
});

server = (await load("server")) || DEFAULT_SERVER;
token = await load("token");
mic.selfOnly = (await load("selfOnly")) === "1";
serverIn.value = server;
tokenIn.value = token;
selfOnlyIn.checked = mic.selfOnly;
await createPage();
setup();
