/**
 * G2 lock test: does an Even Hub plugin keep the glasses mic and a WebSocket alive while
 * the phone is locked? Streams glasses PCM plus a once-a-second heartbeat to receiver.mjs.
 * Heartbeats are queued while the socket is down and flushed on reconnect, so the receiver
 * can tell "JS kept running but the network was cut" from "JS was frozen".
 *
 * Glasses: tap = beep on the phone (audio-out test), double tap = exit.
 */
import {
	AudioInputSource,
	CreateStartUpPageContainer,
	OsEventTypeList,
	TextContainerProperty,
	TextContainerUpgrade,
	waitForEvenAppBridge,
} from "@evenrealities/even_hub_sdk";

const RECEIVER = (import.meta.env.VITE_RECEIVER as string | undefined) ?? "wss://machine.taila84aa1.ts.net:8443/g2test";
const run = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}`;
const started = Date.now();

const phone = document.getElementById("app")!;
const show = (s: string) => (phone.textContent = s);

// --- socket with a heartbeat backlog -----------------------------------------------
let ws: WebSocket | undefined;
let wsUp = false;
let reconnects = 0;
const backlog: string[] = [];
function sendJson(msg: Record<string, unknown>): void {
	const line = JSON.stringify({ run, t: Date.now(), ...msg });
	if (wsUp && ws) ws.send(line);
	else {
		backlog.push(line);
		if (backlog.length > 3600) backlog.shift();
	}
}
function connect(): void {
	ws = new WebSocket(RECEIVER);
	ws.binaryType = "arraybuffer";
	ws.onopen = () => {
		wsUp = true;
		sendJson({ type: "open", reconnects, backlog: backlog.length });
		for (const line of backlog.splice(0)) ws!.send(line);
	};
	ws.onclose = (e) => {
		if (wsUp) reconnects++;
		wsUp = false;
		sendJson({ type: "ws-closed", code: e.code });
		setTimeout(connect, 2000);
	};
	ws.onerror = () => {
		/* onclose follows */
	};
}
connect();

// --- glasses --------------------------------------------------------------------
const bridge = await waitForEvenAppBridge();
const screen = new TextContainerProperty({
	xPosition: 0,
	yPosition: 0,
	width: 576,
	height: 288,
	borderWidth: 0,
	borderColor: 5,
	paddingLength: 4,
	containerID: 1,
	containerName: "status",
	content: "lock test starting…",
	isEventCapture: 1,
});
const created = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum: 1, textObject: [screen] }));
sendJson({
	type: "hello",
	created,
	ua: navigator.userAgent,
	rtc: typeof RTCPeerConnection,
	getUserMedia: typeof navigator.mediaDevices?.getUserMedia,
	audioContext: typeof AudioContext,
	device: await bridge.getDeviceInfo().catch(() => null),
});

// --- mic, with a watchdog that reopens it ---------------------------------------
let frames = 0;
let bytes = 0;
let unsent = 0;
let lastFrameAt = 0;
let micRestarts = 0;
async function micOn(): Promise<void> {
	await bridge.audioControl(true, AudioInputSource.Glasses);
	lastFrameAt = Date.now();
}
await micOn();

// --- audio out (tap = beep) -----------------------------------------------------
let ctx: AudioContext | undefined;
function beep(): void {
	try {
		ctx ??= new AudioContext();
		void ctx.resume();
		const osc = ctx.createOscillator();
		const gain = ctx.createGain();
		gain.gain.value = 0.2;
		osc.frequency.value = 880;
		osc.connect(gain).connect(ctx.destination);
		osc.start();
		osc.stop(ctx.currentTime + 0.25);
		sendJson({ type: "beep", state: ctx.state });
	} catch (err) {
		sendJson({ type: "beep", error: String(err) });
	}
}
let beepEveryMinute = false;

// --- events -----------------------------------------------------------------------
const kind = (e?: { eventType?: OsEventTypeList }) => (e ? (e.eventType ?? OsEventTypeList.CLICK_EVENT) : null);
bridge.onEvenHubEvent((event) => {
	const pcm = event.audioEvent?.audioPcm;
	if (pcm) {
		frames++;
		bytes += pcm.length;
		lastFrameAt = Date.now();
		if (wsUp && ws) ws.send(pcm);
		else unsent += pcm.length;
	}
	const type = kind(event.sysEvent) ?? kind(event.textEvent);
	if (type === null) return;
	sendJson({ type: "glasses-event", event: OsEventTypeList[type] ?? type });
	if (type === OsEventTypeList.DOUBLE_CLICK_EVENT) void bridge.shutDownPageContainer(1);
	else if (type === OsEventTypeList.CLICK_EVENT) {
		// first tap beeps once and arms a beep a minute, so audio out can be checked while locked
		beepEveryMinute = true;
		beep();
	} else if (type === OsEventTypeList.SYSTEM_EXIT_EVENT || type === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
		void bridge.audioControl(false);
	}
});
bridge.onDeviceStatusChanged((s) => sendJson({ type: "device", status: s.toJson() }));
document.addEventListener("visibilitychange", () => sendJson({ type: "visibility", state: document.visibilityState }));
window.addEventListener("pagehide", () => sendJson({ type: "pagehide" }));
window.addEventListener("pageshow", () => sendJson({ type: "pageshow" }));

// --- once a second: heartbeat, watchdog, screen -------------------------------------
let seq = 0;
let lastFrames = 0;
setInterval(() => {
	const now = Date.now();
	const fps = frames - lastFrames;
	lastFrames = frames;
	sendJson({ type: "hb", seq: ++seq, frames, bytes, unsent, fps, micRestarts, reconnects, vis: document.visibilityState, ctx: ctx?.state });
	if (now - lastFrameAt > 3000) {
		micRestarts++;
		sendJson({ type: "mic-restart", silentFor: now - lastFrameAt });
		void bridge.audioControl(false).then(micOn);
	}
	if (beepEveryMinute && seq % 60 === 0) beep();
	if (seq % 2 === 0) {
		const up = Math.round((now - started) / 1000);
		const text = `LOCK TEST  ${Math.floor(up / 60)}m${String(up % 60).padStart(2, "0")}s\nmic ${fps}/s  frames ${frames}\nmic restarts ${micRestarts}\nnet ${wsUp ? "up" : "DOWN"}  reconnects ${reconnects}\ntap: beep  double tap: exit`;
		show(text);
		void bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: "status", content: text }));
	}
}, 1000);
