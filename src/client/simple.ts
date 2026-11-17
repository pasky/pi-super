/**
 * Simple mode (docs/simple.md): the whole app is one conversation and one button.
 *
 * Everything that makes it work is the full app's — the meta chat socket, the voice call,
 * the passkey gate — so this file is only the face: what to show, and what the button does.
 */

import "./simple.css";
import { authState, gate } from "./auth.js";
import { type ChatItem, createMeta, type ItemView } from "./meta.js";
import { simpleStrings } from "./simple-strings.js";
import { createVoice, type VoiceState, wordOverlap } from "./voice.js";

// the instance's language (--lang) is in the auth state, which is reachable before login
const T = simpleStrings(await authState().then((s) => s.lang).catch(() => undefined));

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const convo = $("convo");
const hint = $("hint");
const statusLine = $("status");
const talk = $("btn-talk");
const hush = $("btn-hush");
const mute = $("btn-mute");
$("hush-label").textContent = T.stop;
let muted = false;
hint.textContent = T.hint;

/**
 * Two system notes are shown, because they are about *her*: a request that a restart left
 * unanswered (the server shows it once and then forgets it), and the brain falling over.
 * Both get told in her words.
 */
const UNANSWERED = /^unanswered since [^\n]*\n([\s\S]*)$/;
const BROKEN = /^meta agent (exited|failed to start)/;
function systemText(item: ChatItem): string | undefined {
	if (item.kind !== "system") return undefined;
	const lost = UNANSWERED.exec(item.text ?? "");
	if (lost) return T.unanswered(lost[1] ?? "");
	return BROKEN.test(item.text ?? "") ? T.broken : undefined;
}

/** how long a fresh answer may wait for the voice to read it before we decide it was not */
const READING_GRACE_MS = 20_000;
/** an answer the voice's words cover this well was heard; below it, something was left out */
const HEARD = 0.6;
/** when each item reached this page; items from before it loaded count as long settled */
const arrived = new Map<number, number>();
/** set once the transcript the page loaded with is in: later items are news */
let loaded = false;
let recheck: ReturnType<typeof setTimeout> | undefined;
/** look again once an answer held back for the voice to read has had its chance */
function recheckAt(at: number): void {
	if (recheck) return;
	recheck = setTimeout(() => {
		recheck = undefined;
		meta.refresh();
	}, Math.max(0, at - Date.now()) + 100);
}

/**
 * The conversation as it happened. In a call, what she said and what the voice said are the
 * conversation (the call's own transcript, so what she reads is what she heard). The brain's
 * answer is shown as well only where the voice left something out — in its own colour,
 * labelled as the full answer — and as the plain answer when nobody was on the line to hear
 * it. Her words as handed to the brain are not shown twice.
 */
function decide(items: ChatItem[]): Map<number, ItemView> {
	const out = new Map<number, ItemView>();
	const live = voice.state === "live" || voice.state === "connecting";
	const heardIdx = items.flatMap((it, i) => (it.kind === "voice" && it.role === "user" ? [i] : []));
	for (const [i, it] of items.entries()) {
		if (it.kind === "voice") {
			out.set(it.id, { show: true });
		} else if (it.kind === "user") {
			// already on screen as what the call heard (a nearby turn with the same words)
			const echoed = heardIdx.some((h) => Math.abs(h - i) <= 4 && wordOverlap(it.text ?? "", items[h]?.text ?? "") >= 0.4);
			out.set(it.id, { show: !echoed });
		} else if (it.kind === "speak" && it.speech === "status") {
			// "still on it": worth seeing while she waits, noise once the answer is there
			const answered = items.slice(i + 1).some((a) => a.kind === "speak" && a.speech !== "status");
			out.set(it.id, { show: !answered, className: "progress" });
		} else if (it.kind === "speak") {
			// what the voice said between the turn this answers and her next one
			const from = heardIdx.filter((h) => h < i).at(-1) ?? -1;
			const to = heardIdx.find((h) => h > i) ?? items.length;
			const said = items
				.slice(from + 1, to)
				// (a status the voice mentioned is not a reading of this answer)
				.filter((s) => s.kind === "voice" && s.role === "assistant")
				.map((s) => s.text ?? "")
				.join(" ");
			if (!arrived.has(it.id)) arrived.set(it.id, loaded ? Date.now() : 0);
			const due = (arrived.get(it.id) ?? 0) + READING_GRACE_MS;
			// the voice may still be about to read it: hold it back rather than flash it
			const reading = live && Date.now() < due;
			if (wordOverlap(it.text ?? "", said) >= HEARD) out.set(it.id, { show: false });
			else if (reading) {
				out.set(it.id, { show: false });
				recheckAt(due);
			} else if (said) out.set(it.id, { show: true, className: "full", label: T.fullAnswer });
			else out.set(it.id, { show: true });
		} else {
			out.set(it.id, { show: systemText(it) !== undefined });
		}
	}
	return out;
}

const meta = createMeta(convo, { decide, speakPrefix: "", text: (item) => systemText(item) ?? item.text ?? "" });
// the brain hears every turn, whatever the voice model decides, and she hears when it is
// still working (see VoiceOptions)
const voice = createVoice(meta, { forwardEveryTurn: true, speakStatus: true });

let busy = false;
let detail: string | undefined;

function refresh(): void {
	const s: VoiceState = voice.state;
	talk.className = s;
	$("talk-icon").textContent = s === "idle" || s === "error" ? "📞" : "📴";
	$("talk-label").textContent = s === "idle" ? T.talk : s === "error" ? T.retry : T.hangUp;
	hush.hidden = s !== "live";
	mute.hidden = s !== "live";
	// a hang-up or a redial gives back a live microphone
	if (s !== "live") muted = false;
	mute.classList.toggle("on", muted);
	$("mute-icon").textContent = muted ? "🔇" : "🎙";
	$("mute-label").textContent = muted ? T.unmute : T.mute;
	statusLine.classList.toggle("err", s === "error");
	statusLine.textContent =
		s === "error"
			? T.failed
			: s === "live" && muted
				? T.muted
			: s === "connecting"
				? T.connecting
				: busy
					? T.working
					: s === "live"
						? T.listening
						: T.ready;
	statusLine.title = detail ?? "";
	hint.hidden = convo.querySelector(".chat:not([hidden])") !== null;
}
// createMeta adds, replaces and hides nodes on its own schedule; the hello follows them
new MutationObserver(refresh).observe(convo, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });

meta.onState = (state) => {
	// the first state comes right after the transcript the page loaded with
	loaded = true;
	busy = state.busy;
	refresh();
};
// A spoken update with nobody on the line is still on the screen; that is all it can be.
meta.onSpeak = ({ message, kind }) => {
	lineQuietSince = Date.now();
	voice.pushUpdate(message, kind);
};

/**
 * Silence on the line while the brain works is where she decides it is broken. The brain's
 * own progress notes cover the start of slow work (muaddib nudges after a few seconds), but
 * a long lookup can still leave half a minute of nothing — so after STILL_WORKING_MS of
 * quiet with a request in flight, the voice says so itself. No model involved, so it cannot
 * be skipped.
 */
const STILL_WORKING_MS = 25_000;
let lineQuietSince = Date.now();
setInterval(() => {
	if (!busy || voice.state !== "live") {
		lineQuietSince = Date.now();
		return;
	}
	if (Date.now() - lineQuietSince < STILL_WORKING_MS) return;
	lineQuietSince = Date.now();
	voice.pushUpdate(T.stillWorking, "status");
}, 1000);

voice.onState = (_s, d) => {
	detail = d;
	refresh();
	// whether a call is up decides how the brain's answers are shown
	meta.refresh();
	if (voice.state === "idle") reloadIfStale();
};
// The call's transcript is the conversation: the server records it and sends it back as
// items (and journals it, so a turn that never reached the brain can be found).
voice.onTranscript = (role, text) => {
	lineQuietSince = Date.now();
	meta.logVoice(role, text);
};
voice.onNotice = (text) => {
	detail = text;
	refresh();
};

talk.onclick = () => {
	const s = voice.state;
	if (s === "connecting" || s === "live") {
		voice.stop({ clearError: true });
		return;
	}
	// a failed dial keeps its error until it is dismissed; the retry is that dismissal
	if (s === "error") voice.stop({ clearError: true });
	void voice.start();
};
hush.onclick = () => voice.hush();
mute.onclick = () => {
	muted = voice.toggleMute();
	refresh();
};
// a car kit or a watch can mute the call too (Android wrapper)
voice.onMute = (m) => {
	muted = m;
	refresh();
};

/**
 * The voice's voice. Remembered per phone, and applied by redialling when a call is up,
 * so it can be auditioned. The conversation survives a redial: it lives in the brain.
 */
const voicePick = $("voice-pick");
const voiceSelect = $<HTMLSelectElement>("voice-select");
$("voice-label").textContent = T.voice;
voice.preferredVoice = localStorage.getItem("voice") ?? undefined;
void voice
	.loadConfig()
	.then((cfg) => {
		const voices = cfg.voices ?? [];
		if (voices.length < 2) return;
		const current = voice.preferredVoice && voices.includes(voice.preferredVoice) ? voice.preferredVoice : cfg.voice;
		for (const v of voices) voiceSelect.append(new Option(v, v, false, v === current));
		voicePick.hidden = false;
	})
	.catch(() => {});
voiceSelect.onchange = () => {
	voice.preferredVoice = voiceSelect.value;
	localStorage.setItem("voice", voiceSelect.value);
	if (voice.state === "live" || voice.state === "connecting") {
		voice.stop({ clearError: true });
		void voice.start();
	}
};

/**
 * A redeployed server announces its build; a stale page reloads itself — but never during a
 * call, which a reload would simply end.
 */
const myBuild = Array.from(document.scripts)
	.map((s) => s.src.match(/assets\/simple-[\w-]+\.js/)?.[0])
	.find(Boolean);
let pendingBuild: string | undefined;
meta.onBuild = (build) => {
	if (!myBuild || build === myBuild || sessionStorage.getItem("reloadedFor") === build) return;
	pendingBuild = build;
	reloadIfStale();
};
function reloadIfStale(): void {
	if (!pendingBuild || voice.state !== "idle") return;
	sessionStorage.setItem("reloadedFor", pendingBuild);
	location.reload();
}

// ?debug=1: the same handles the full app exposes, for the e2e harness and devtools
if (new URLSearchParams(location.search).has("debug")) {
	(window as unknown as Record<string, unknown>).piSuper = { voice, meta };
}

refresh();
void gate();
