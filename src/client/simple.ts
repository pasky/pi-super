/**
 * Simple mode (docs/simple.md): the whole app is one conversation and one button.
 *
 * Everything that makes it work is the full app's — the meta chat socket, the voice call,
 * the passkey gate — so this file is only the face: what to show, and what the button does.
 */

import "./simple.css";
import { authState, gate } from "./auth.js";
import { type ChatItem, createMeta } from "./meta.js";
import { simpleStrings } from "./simple-strings.js";
import { createVoice, type VoiceState } from "./voice.js";

// the instance's language (--lang) is in the auth state, which is reachable before login
const T = simpleStrings(await authState().then((s) => s.lang).catch(() => undefined));

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const convo = $("convo");
const hint = $("hint");
const caption = $("caption");
const statusLine = $("status");
const talk = $("btn-talk");
const hush = $("btn-hush");
$("hush-label").textContent = T.stop;
hint.textContent = T.hint;

/**
 * Only what was said: her request and super's spoken answer. Tool calls and system notes are
 * meaningless to her, and super's written replies are notes to itself here — the simple
 * prompt tells it that `speak` is the only thing she sees.
 *
 * Two system notes are the exception, because they are about *her*: a request that a
 * restart left unanswered (the server shows it once and then forgets it), and super
 * falling over. Both get told in her words.
 */
const UNANSWERED = /^unanswered since [^\n]*\n([\s\S]*)$/;
const BROKEN = /^meta agent (exited|failed to start)/;
function systemText(item: ChatItem): string | undefined {
	if (item.kind !== "system") return undefined;
	const lost = UNANSWERED.exec(item.text ?? "");
	if (lost) return T.unanswered(lost[1] ?? "");
	return BROKEN.test(item.text ?? "") ? T.broken : undefined;
}
const shown = (item: ChatItem): boolean => item.kind === "user" || item.kind === "speak" || systemText(item) !== undefined;
const meta = createMeta(convo, { show: shown, speakPrefix: "", text: (item) => systemText(item) ?? item.text ?? "" });
const voice = createVoice(meta);

let busy = false;
let detail: string | undefined;

function refresh(): void {
	const s: VoiceState = voice.state;
	talk.className = s;
	$("talk-icon").textContent = s === "idle" || s === "error" ? "📞" : "📴";
	$("talk-label").textContent = s === "idle" ? T.talk : s === "error" ? T.retry : T.hangUp;
	hush.hidden = s !== "live";
	statusLine.classList.toggle("err", s === "error");
	statusLine.textContent =
		s === "error"
			? T.failed
			: s === "connecting"
				? T.connecting
				: busy
					? T.working
					: s === "live"
						? T.listening
						: T.ready;
	statusLine.title = detail ?? "";
	hint.hidden = convo.childElementCount > 0;
}
// createMeta adds and replaces nodes on its own schedule; the empty-state hint follows them
new MutationObserver(refresh).observe(convo, { childList: true });

meta.onState = (state) => {
	busy = state.busy;
	refresh();
};
// A spoken update with nobody on the line is still on the screen; that is all it can be.
meta.onSpeak = ({ message, kind }) => void voice.pushUpdate(message, kind);

voice.onState = (_s, d) => {
	detail = d;
	refresh();
	if (voice.state === "idle") reloadIfStale();
};
// What the call just heard (and said), for a moment: the one feedback that she was
// understood before super's answer arrives.
let captionTimer: ReturnType<typeof setTimeout> | undefined;
voice.onTranscript = (role, text) => {
	meta.logVoice(role, text);
	// Only her side: the voice's side is the bubble it is reading out (word for word, per
	// the voice prompt), and a second copy of it underneath is one too many.
	if (role !== "user") return;
	caption.textContent = `“${text}”`;
	caption.className = role;
	clearTimeout(captionTimer);
	captionTimer = setTimeout(() => {
		caption.textContent = "";
	}, 8000);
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
