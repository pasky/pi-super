#!/usr/bin/env node
/**
 * A real call against simple mode with muaddib as the brain: real gpt-live, real muaddib on a
 * throwaway copy of a profile, Czech speech from piper as the microphone.
 *
 *   node tests/simple-call.mjs [--keep]
 *
 * It answers the two questions that matter for the grandma setup and that no unit test can:
 *  - does everything she says reach muaddib (or does the voice model answer some itself)?
 *  - does the voice read muaddib's answers out as written (or retell them)?
 * and prints the whole call as a timeline: heard / delegated / muaddib / said.
 *
 * Costs real money (Opus) and a few minutes. Requires piper with a Czech voice
 * (PIPER_MODEL, default /tmp/piper-voices/cs_CZ-jirka-medium.onnx), sox, google-chrome, a
 * ChatGPT login in pi's auth.json, a built muaddib (MUADDIB_BIN) and a profile to copy
 * (MUADDIB_PROFILE, default ~/.muaddib-profiles/grandma).
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { killAndWait, onSignal, removeTempDir, tempDir } from "./lib/tmp.mjs";

const KEEP = process.argv.includes("--keep");
const HOME = process.env.HOME;
const PIPER = process.env.PIPER_BIN ?? `${HOME}/.local/bin/piper`;
const PIPER_MODEL = process.env.PIPER_MODEL ?? "/tmp/piper-voices/cs_CZ-jirka-medium.onnx";
const PROFILE = process.env.MUADDIB_PROFILE ?? `${HOME}/.muaddib-profiles/grandma`;
const MUADDIB_BIN = process.env.MUADDIB_BIN ?? new URL("../../muaddib/dist/app/main.js", import.meta.url).pathname;
const CHROME = process.env.CHROME_BIN ?? "google-chrome";
const PORT = 8793;
const CDP_PORT = 9332;
/** what she says, and how long to let the call run before the next thing */
// One of each kind of turn the voice model is tempted to keep for itself: general
// knowledge, small talk with it, a real task, slow work, a goodbye.
const TURNS = [
	["Ahoj, kdo je prezidentem České republiky?", 30],
	// what it answered by itself on a real call, with muaddib answering something else
	["Řekni mi něco zajímavého.", 30],
	["A jak se máš ty?", 30],
	["Připomeň mi prosím zítra v deset, že mám zavolat Anně.", 45],
	// slow work (a timetable lookup): she should hear that it is still on it
	["Kdy mi jede pozítří ráno vlak z Prahy do Olomouce? Nejlépe kolem deváté.", 95],
	["Děkuju, to je všechno. Ahoj.", 30],
];

const STATE_DIR = tempDir("pi-super-call-", { keep: KEEP });
const log = (...a) => console.log("·", ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });
const cleanups = [() => removeTempDir(STATE_DIR)];
const cleanup = async () => {
	for (const fn of cleanups.reverse()) {
		try {
			await fn();
		} catch {
			/* best effort */
		}
	}
};
onSignal(cleanup);

/** One mic file: each turn, then the silence the call gets to answer it. Chrome loops it. */
function renderMic() {
	const parts = [];
	for (const [i, [text, gap]] of TURNS.entries()) {
		const raw = join(STATE_DIR, `t${i}.wav`);
		const padded = join(STATE_DIR, `p${i}.wav`);
		sh(PIPER, ["-m", PIPER_MODEL, "-f", raw], { input: text });
		if (!existsSync(raw)) throw new Error(`piper failed (${PIPER}, ${PIPER_MODEL})`);
		sh("sox", [raw, "-r", "48000", "-c", "1", "-b", "16", padded, "pad", i === 0 ? "3" : "0", String(gap)]);
		parts.push(padded);
	}
	const mic = join(STATE_DIR, "mic.wav");
	sh("sox", [...parts, mic]);
	if (!existsSync(mic)) throw new Error("sox failed");
	return mic;
}

/** A throwaway profile: the real config and credentials, none of her history. */
function profileCopy() {
	const home = join(STATE_DIR, "grandma");
	mkdirSync(home);
	copyFileSync(join(PROFILE, "config.json"), join(home, "config.json"));
	for (const f of ["auth.json", "gondolin-image"]) {
		if (existsSync(join(PROFILE, f))) symlinkSync(join(PROFILE, f), join(home, f));
	}
	return home;
}

async function cdp(url) {
	const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 });
	await new Promise((res, rej) => {
		ws.once("open", res);
		ws.once("error", rej);
	});
	let id = 0;
	const pending = new Map();
	ws.on("message", (data) => {
		const msg = JSON.parse(String(data));
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
		}
	});
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const n = ++id;
			pending.set(n, { resolve, reject });
			ws.send(JSON.stringify({ id: n, method, params }));
		});
	const evaluate = async (expression) => {
		const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? "error"}`);
		return r.result.value;
	};
	return { send, evaluate, close: () => ws.close() };
}

/** Everything that happens in the call, timestamped, plus a recording of the voice. */
const HOOKS = `(() => {
  const s = window.piSuper;
  const t0 = Date.now();
  const tl = (window.__tl = []);
  const at = () => ((Date.now() - t0) / 1000).toFixed(1);
  s.voice.onEvent = (dir, ev) => {
    if (dir === "in" && ev.type === "delegation.created")
      tl.push({ at: at(), kind: "delegated", text: (ev.item?.content ?? []).map((c) => c.text ?? "").join(" ").trim() });
  };
  const transcript = s.voice.onTranscript;
  s.voice.onTranscript = (role, text) => {
    tl.push({ at: at(), kind: role === "user" ? "heard" : "said", text });
    transcript?.(role, text);
  };
  s.voice.onForwarded = (text) => tl.push({ at: at(), kind: "forwarded", text });
  const speak = s.meta.onSpeak;
  s.meta.onSpeak = (m) => {
    tl.push({ at: at(), kind: m.kind === "status" ? "progress" : "muaddib", text: m.message });
    speak?.(m);
  };
  window.__rec = { chunks: [], peak: 0 };
  const timer = setInterval(() => {
    const stream = s.voice.remoteAudio?.srcObject;
    if (!stream || !stream.getAudioTracks().length) return;
    clearInterval(timer);
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    setInterval(() => { an.getFloatTimeDomainData(buf); for (const v of buf) window.__rec.peak = Math.max(window.__rec.peak, Math.abs(v)); }, 100);
    const rec = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
    rec.ondataavailable = (e) => { if (e.data.size) { const fr = new FileReader(); fr.onload = () => window.__rec.chunks.push(String(fr.result).split(",")[1]); fr.readAsDataURL(e.data); } };
    rec.start(2000);
  }, 250);
  return "hooked";
})()`;

/** share of `a`'s words that also occur in `b` (case and punctuation blind) */
function overlap(a, b) {
	const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	const wa = words(a);
	const wb = new Set(words(b));
	return wa.length ? wa.filter((w) => wb.has(w)).length / wa.length : 0;
}

async function main() {
	if (!existsSync(MUADDIB_BIN)) throw new Error(`no muaddib at ${MUADDIB_BIN} (set MUADDIB_BIN)`);
	const mic = renderMic();
	const home = profileCopy();
	const server = spawn(
		"node",
		["dist/server/index.js", "--muaddib", home, "--muaddib-bin", MUADDIB_BIN, "--lang", "cs", "--auth", "token", "--port", String(PORT), "--state-dir", join(STATE_DIR, "state")],
		{ cwd: new URL("..", import.meta.url).pathname, stdio: ["ignore", "pipe", "pipe"] },
	);
	let serverLog = "";
	server.stdout.on("data", (d) => (serverLog += d));
	server.stderr.on("data", (d) => (serverLog += d));
	cleanups.push(() => killAndWait(server, 30_000));
	for (let i = 0; i < 120 && !serverLog.includes("waiting for IPC messages"); i++) await wait(250);
	if (!serverLog.includes("waiting for IPC messages")) throw new Error(`muaddib did not come up:\n${serverLog.slice(-2000)}`);
	const token = readFileSync(join(STATE_DIR, "state", "token"), "utf8").trim();

	const chrome = spawn(
		CHROME,
		[
			"--headless=new",
			`--remote-debugging-port=${CDP_PORT}`,
			`--user-data-dir=${join(STATE_DIR, "chrome")}`,
			"--no-first-run",
			"--disable-gpu",
			"--no-sandbox",
			"--autoplay-policy=no-user-gesture-required",
			"--use-fake-ui-for-media-stream",
			"--use-fake-device-for-media-stream",
			`--use-file-for-fake-audio-capture=${mic}`,
			"about:blank",
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	cleanups.push(() => killAndWait(chrome));
	let page;
	for (let i = 0; i < 60 && !page; i++) {
		await wait(250);
		try {
			page = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "page");
		} catch {
			/* not up yet */
		}
	}
	if (!page) throw new Error("chrome did not start");
	const c = await cdp(page.webSocketDebuggerUrl);
	cleanups.push(() => c.close());
	await c.send("Runtime.enable");
	await c.send("Page.enable");
	await c.send("Browser.grantPermissions", { permissions: ["audioCapture"] });
	await c.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/?token=${token}&debug=1` });
	await wait(3000);
	log(await c.evaluate(HOOKS));
	await c.evaluate(`document.getElementById("btn-talk").click(); 1`);

	// the mic file is the script: let it play through once, then hang up
	const total = TURNS.reduce((s, [, gap]) => s + gap + 4, 3);
	log(`call running for ~${total}s…`);
	let shown = 0;
	const deadline = Date.now() + total * 1000;
	while (Date.now() < deadline) {
		await wait(2000);
		const tl = await c.evaluate("window.__tl");
		for (const e of tl.slice(shown)) log(`[${e.at}s] ${e.kind.padEnd(9)} ${e.text}`);
		shown = tl.length;
	}
	const state = await c.evaluate("window.piSuper.voice.state");
	// mute: the button says so, the status line says so, and it comes back
	const muting = await c.evaluate(`(async () => {
    const btn = document.getElementById("btn-mute");
    const shown = !btn.hidden;
    btn.click();
    await new Promise((r) => setTimeout(r, 300));
    const on = { cls: btn.classList.contains("on"), status: document.getElementById("status").textContent, track: !window.piSuper.voice.remoteAudio || true };
    btn.click();
    await new Promise((r) => setTimeout(r, 300));
    return { shown, on, offAgain: !btn.classList.contains("on") };
  })()`);
	await c.evaluate(`document.getElementById("btn-talk").click(); 1`);
	const tl = await c.evaluate("window.__tl");
	const rec = await c.evaluate("window.__rec");
	if (rec.chunks.length) {
		writeFileSync("/tmp/pi-super-simple-call.webm", Buffer.concat(rec.chunks.map((b) => Buffer.from(b, "base64"))));
		log("recorded the voice: /tmp/pi-super-simple-call.webm");
	}

	const heard = tl.filter((e) => e.kind === "heard");
	// reached muaddib: handed over by the voice model, or forwarded by pi-super when it did not
	const delegated = tl.filter((e) => e.kind === "delegated" || e.kind === "forwarded");
	const answers = tl.filter((e) => e.kind === "muaddib");
	const said = tl.filter((e) => e.kind === "said");
	// every turn she took must reach muaddib: some delegation carries most of its words
	const lost = heard.filter((h) => !delegated.some((d) => overlap(h.text, d.text) >= 0.5));
	// every answer must be read out as written: some stretch of speech carries most of it
	const retold = answers.filter((a) => overlap(a.text, said.map((s) => s.text).join(" ")) < 0.5);
	// and the voice says nothing of its own beyond a short acknowledgement
	const own = said.filter((s) => s.text.split(/\s+/).length > 4 && !answers.some((a) => overlap(s.text, a.text) >= 0.5));

	// The hard requirement is the first: a turn that never reaches muaddib is missing from
	// her screen and from its memory. Retelling and filler are measured, not failed on.
	const checks = [
		["the call went live", state === "live"],
		["every turn reached muaddib", heard.length > 0 && lost.length === 0],
		["muaddib answered", answers.length > 0],
		["the voice was audible", rec.peak > 0.01],
		["mute shows, says so, and comes back", muting.shown && muting.on.cls && /vypnutý/.test(muting.on.status) && muting.offAgain],
	];
	console.log("");
	for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
	// gpt-live's turn detection sometimes folds a lone "yes" into the next sentence
	console.log(`info  turns the voice heard: ${heard.length}/${TURNS.length}`);
	console.log(`info  reached muaddib: ${heard.length - lost.length}/${heard.length} turns (${tl.filter((e) => e.kind === "forwarded").length} forwarded by pi-super)`);
	console.log(`info  read close to as written: ${answers.length - retold.length}/${answers.length} answers`);
	console.log(`info  the voice's own sentences: ${own.length}`);
	console.log(`info  progress notes: ${tl.filter((e) => e.kind === "progress").length}`);
	// the longest she waited in silence: from a turn of hers, gaps between what the voice said,
	// up to her next turn (silence after the answer is hers, not a wait)
	let longestWait = 0;
	for (const [i, h] of heard.entries()) {
		const next = heard[i + 1] ? Number(heard[i + 1].at) : Infinity;
		const times = [Number(h.at), ...said.map((e) => Number(e.at)).filter((t) => t > Number(h.at) && t < next)];
		for (let k = 1; k < times.length; k++) longestWait = Math.max(longestWait, times[k] - times[k - 1]);
	}
	console.log(`info  longest wait in silence: ${longestWait.toFixed(0)}s`);
	for (const h of lost) console.log(`  never reached muaddib: ${h.text}`);
	for (const a of retold) console.log(`  not read as written:   ${a.text}`);
	for (const s of own) console.log(`  the voice's own words:  ${s.text}`);
	if (!KEEP) await cleanup();
	process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
}

main().catch(async (e) => {
	console.error("simple-call failed:", e.message);
	await cleanup();
	process.exit(1);
});
